import { createServer } from 'node:http';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';

const ENVELOPE_HEADER_BYTES = 4;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export function sealEnvelope(keyBuf, frame, peerId = 1) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
  const plaintext = Buffer.from(JSON.stringify(frame), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const header = Buffer.allocUnsafe(ENVELOPE_HEADER_BYTES);
  header.writeUInt32BE(peerId >>> 0, 0);
  return Buffer.concat([header, iv, encrypted, tag]);
}

export function openEnvelope(keyBuf, raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (buf.length < ENVELOPE_HEADER_BYTES + IV_BYTES + AUTH_TAG_BYTES) {
    throw new Error('Sealed collab envelope is too short.');
  }
  const peerId = buf.readUInt32BE(0);
  const iv = buf.subarray(ENVELOPE_HEADER_BYTES, ENVELOPE_HEADER_BYTES + IV_BYTES);
  const tag = buf.subarray(buf.length - AUTH_TAG_BYTES);
  const ciphertext = buf.subarray(ENVELOPE_HEADER_BYTES + IV_BYTES, buf.length - AUTH_TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return { peerId, frame: JSON.parse(plaintext.toString('utf8')) };
}

export async function startWsReplayServer(data, options = {}) {
  const keyBuf = options.keyBuf ?? randomBytes(32);
  const writeTokenBuf = options.writeTokenBuf ?? randomBytes(16);
  const roomId = options.roomId ?? 'speedwsroom00001';
  const secret = Buffer.concat([keyBuf, writeTokenBuf]).toString('base64url');
  const helperTexts = new Map((data.helpers ?? []).map(helper => [helper.id, helper.text]));
  const helperParents = new Map(
    (data.helpers ?? []).map(helper => {
      const lastLine = helper.text.trim().split('\n').at(-1);
      return [helper.id, lastLine ? JSON.parse(lastLine).id : null];
    }),
  );

  const serverStats = {
    connections: 0,
    hellosReceived: 0,
    framesReceived: 0,
    framesSent: 0,
    bytesSent: 0,
    bytesReceived: 0,
    snapshotChunksSent: 0,
    transcriptFetchesServed: 0,
  };

  let activeSocket = null;
  let burstTimers = [];
  let burstDoneTimer = null;
  let activeBurstFinish = null;
  let clientConnected = false;
  let closed = false;
  const waitingClients = new Set();

  const httpServer = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });

  const sendFrame = (socket, frame) => {
    if (!socket || socket.readyState !== 1) return false;
    const envelope = sealEnvelope(keyBuf, frame, 1);
    socket.send(envelope);
    serverStats.framesSent++;
    serverStats.bytesSent += envelope.byteLength;
    return true;
  };

  const sendHelperProgress = (socket, tick) => {
    for (const [index, helper] of (data.helpers ?? []).entries()) {
      sendFrame(socket, {
        t: 'bus',
        channel: 'task:subagent:progress',
        data: {
          index,
          agent: 'scout',
          task: `Inspect batch ${index}`,
          sessionFile: helper.file,
          progress: {
            index,
            id: helper.id,
            agent: 'scout',
            task: `Inspect batch ${index}`,
            status: 'running',
            stage: `Reading source ${tick}`,
            completionPercent: tick % 100,
            lastIntent: 'Reading recorded source',
            currentTool: 'read',
            currentToolArgs: 'src/fixture.ts',
            recentTools: [],
            recentOutput: [`Progress ${tick}`],
            toolCount: tick,
            requests: tick + 1,
            tokens: tick * 100,
            cost: 0,
            durationMs: tick * (data.helperIntervalMs ?? 250),
          },
        },
      });
    }
  };

  httpServer.on('upgrade', (request, socket, head) => {
    const pathname = (request.url ?? '').split('?')[0];
    if (pathname !== `/r/${roomId}`) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, ws => {
      wss.emit('connection', ws, request);
    });
  });

  wss.on('connection', ws => {
    serverStats.connections++;
    activeSocket = ws;

    ws.on('error', () => {
      // Ignore client transport errors so the replay server never emits uncaught socket errors.
    });

    ws.on('message', raw => {
      const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      serverStats.framesReceived++;
      serverStats.bytesReceived += buf.byteLength;
      let decoded;
      try {
        decoded = openEnvelope(keyBuf, buf);
      } catch {
        return;
      }
      const { frame } = decoded;
      if (!frame || typeof frame !== 'object') return;
      try {
        if (frame.t === 'hello') {
          serverStats.hellosReceived++;
          const agents = (data.helpers ?? []).map(helper => ({
            id: helper.id,
            displayName: helper.id,
            kind: 'sub',
            status: 'running',
            hasSessionFile: true,
            createdAt: Date.now(),
            lastActivity: Date.now(),
          }));
          sendFrame(ws, {
            t: 'welcome',
            proto: 3,
            header: data.header,
            state: data.state,
            agents,
            entryCount: data.entries.length,
          });
          const chunkSize = 200;
          const total = data.entries.length;
          for (let offset = 0; offset < total; offset += chunkSize) {
            const chunk = data.entries.slice(offset, offset + chunkSize);
            const final = offset + chunkSize >= total;
            sendFrame(ws, { t: 'snapshot-chunk', entries: chunk, final });
            serverStats.snapshotChunksSent++;
          }
          sendHelperProgress(ws, 0);
          clientConnected = true;
          for (const waiter of [...waitingClients]) {
            waiter.resolve();
          }
        } else if (frame.t === 'fetch-transcript') {
          const text = helperTexts.get(frame.agentId);
          if (text === undefined) {
            sendFrame(ws, {
              t: 'transcript',
              reqId: frame.reqId,
              error: `Unknown helper ${frame.agentId}`,
              text: '',
              newSize: 0,
            });
          } else {
            const bytes = Buffer.from(text, 'utf8');
            const rawFrom = Number(frame.fromByte ?? 0);
            const start = Number.isFinite(rawFrom) ? Math.max(0, Math.min(Math.trunc(rawFrom), bytes.length)) : 0;
            const slice = bytes.subarray(start).toString('utf8');
            sendFrame(ws, {
              t: 'transcript',
              reqId: frame.reqId,
              text: slice,
              newSize: bytes.length,
            });
            serverStats.transcriptFetchesServed++;
          }
        }
      } catch {
        // Ignore malformed frame payloads so the message listener never throws uncaught errors.
      }
    });

    ws.on('close', () => {
      if (activeSocket === ws) {
        activeSocket = null;
        stopBurst();
      }
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen(0, '127.0.0.1', () => {
      httpServer.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = httpServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const link = `ws://127.0.0.1:${port}/r/${roomId}.${secret}`;

  const clearBurstTimers = () => {
    for (const timer of burstTimers) clearInterval(timer);
    burstTimers = [];
    if (burstDoneTimer !== null) {
      clearTimeout(burstDoneTimer);
      burstDoneTimer = null;
    }
  };

  const stopBurst = () => {
    clearBurstTimers();
    if (activeBurstFinish !== null) {
      const finishBurst = activeBurstFinish;
      activeBurstFinish = null;
      finishBurst();
    }
  };

  const startBurst = ({
    seconds = 5,
    streamMs = 20,
    helperMs = 250,
    appendMs = 2000,
    toolUpdateMs = 50,
  } = {}) => {
    stopBurst();
    if (!activeSocket || activeSocket.readyState !== 1) {
      throw new Error('No connected WebSocket guest client for burst.');
    }
    const ws = activeSocket;
    let streamText = '';
    let counter = 0;
    let tick = 1;
    let appended = 0;
    let toolCycle = 0;
    let toolTick = 0;
    let activeToolId = null;
    let parentId = data.entries.at(-1)?.id ?? null;
    let streamTimestamp = Date.now();

    const makeMessage = () => ({
      ...data.assistant,
      content: [{ type: 'text', text: streamText }],
      timestamp: streamTimestamp,
      stopReason: 'stop',
    });

    sendFrame(ws, { t: 'event', event: { type: 'agent_start' } });

    const { promise, resolve: finish } = Promise.withResolvers();
    activeBurstFinish = finish;

    burstTimers.push(
      setInterval(() => {
        streamText += `encrypted collab stream chunk ${counter++} `;
        sendFrame(ws, { t: 'event', event: { type: 'message_update', message: makeMessage() } });
      }, streamMs),
    );

    if (toolUpdateMs > 0) {
      burstTimers.push(
        setInterval(() => {
          if (!activeToolId || toolTick >= 8) {
            if (activeToolId) {
              sendFrame(ws, {
                t: 'event',
                event: {
                  type: 'tool_execution_end',
                  toolCallId: activeToolId,
                  toolName: 'bash',
                  result: { content: [{ type: 'text', text: `Tool cycle ${toolCycle} complete.\n` }], details: {} },
                  isError: false,
                },
              });
            }
            activeToolId = `ws-tool-${++toolCycle}`;
            toolTick = 0;
            sendFrame(ws, {
              t: 'event',
              event: {
                type: 'tool_execution_start',
                toolCallId: activeToolId,
                toolName: 'bash',
                args: { command: 'printf "ws stream\\n"', i: 'Streaming over encrypted collab' },
                intent: 'Streaming over encrypted collab',
              },
            });
          } else {
            toolTick++;
            sendFrame(ws, {
              t: 'event',
              event: {
                type: 'tool_execution_update',
                toolCallId: activeToolId,
                toolName: 'bash',
                args: { command: 'printf "ws stream\\n"', i: 'Streaming over encrypted collab' },
                partialResult: {
                  content: [{ type: 'text', text: `WS tool update ${toolCycle}.${toolTick}\n` }],
                  details: { tick: toolTick },
                },
              },
            });
          }
        }, toolUpdateMs),
      );
    }

    if (helperMs > 0 && (data.helpers ?? []).length > 0) {
      burstTimers.push(
        setInterval(() => {
          tick++;
          sendHelperProgress(ws, tick);
        }, helperMs),
      );
    }

    if (appendMs > 0) {
      burstTimers.push(
        setInterval(() => {
          if (streamText) {
            const completed = makeMessage();
            sendFrame(ws, { t: 'event', event: { type: 'message_end', message: completed } });
            const entry = {
              type: 'message',
              id: `speed-ws-live-${++appended}`,
              parentId,
              timestamp: new Date().toISOString(),
              message: completed,
            };
            parentId = entry.id;
            sendFrame(ws, { t: 'entry', entry });
            streamText = '';
            streamTimestamp = Date.now();
          }
          for (const helper of data.helpers ?? []) {
            const id = `${helper.id}-ws-${tick}-${appended}`;
            const line =
              JSON.stringify({
                type: 'message',
                id,
                parentId: helperParents.get(helper.id),
                timestamp: new Date().toISOString(),
                message: {
                  ...data.assistant,
                  timestamp: Date.now(),
                  content: [{ type: 'text', text: `WS helper update ${tick}.` }],
                },
              }) + '\n';
            helperTexts.set(helper.id, (helperTexts.get(helper.id) ?? '') + line);
            helperParents.set(helper.id, id);
          }
        }, appendMs),
      );
    }

    burstDoneTimer = setTimeout(() => {
      clearBurstTimers();
      if (activeToolId) {
        sendFrame(ws, {
          t: 'event',
          event: {
            type: 'tool_execution_end',
            toolCallId: activeToolId,
            toolName: 'bash',
            result: { content: [{ type: 'text', text: 'Done.\n' }], details: {} },
            isError: false,
          },
        });
        activeToolId = null;
      }
      sendFrame(ws, {
        t: 'event',
        event: { type: 'notice', level: 'info', message: '__speed_ws_done__' },
      });
      stopBurst();
    }, seconds * 1000);

    return promise;
  };

  const waitForClient = (timeoutMs = 15000) => {
    if (clientConnected) return Promise.resolve();
    if (closed) return Promise.reject(new Error('WebSocket replay server is already closed.'));
    let timer = null;
    return new Promise((resolveWait, rejectWait) => {
      const waiter = {
        resolve: () => {
          waitingClients.delete(waiter);
          resolveWait();
        },
        reject: error => {
          waitingClients.delete(waiter);
          rejectWait(error);
        },
      };
      timer = setTimeout(() => {
        waiter.reject(new Error('Timed out waiting for WebSocket guest hello.'));
      }, timeoutMs);
      timer.unref?.();
      waitingClients.add(waiter);
    }).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  };

  const close = async () => {
    closed = true;
    stopBurst();
    for (const waiter of [...waitingClients]) {
      waiter.reject(new Error('WebSocket replay server closed before guest hello.'));
    }
    waitingClients.clear();
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore already-closed client sockets.
      }
    }
    await new Promise(resolveClose => wss.close(() => resolveClose()));
    await new Promise(resolveClose => httpServer.close(() => resolveClose()));
  };

  return {
    link,
    port,
    roomId,
    keyBuf,
    writeTokenBuf,
    waitForClient,
    startBurst,
    stats: () => ({ ...serverStats }),
    close,
  };
}
