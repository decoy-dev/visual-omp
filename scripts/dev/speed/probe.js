// Injected by the opt-in CDP harness before React loads. Never imported by the app.
(() => {
  if (window.__REACT_DEVTOOLS_GLOBAL_HOOK__) {
    throw new Error('Disable React DevTools for a comparable speed capture.');
  }
  const production = window.__speedProduction === true;
  const rendererEvidence = [];
  const rootModes = new Set();
  let phase;
  let previousFrame;
  let keyTracking = false;
  let activeKey = null;

  const blank = label => ({
    label,
    startedAt: performance.now(),
    frames: [],
    deliveryLagMs: [],
    longTasks: [],
    commits: 0,
    ...(!production ? { reactMs: 0, components: {}, notifications: 0, subscriberCounts: [] } : {}),
    updates: 0,
    frameKinds: {},
    probeMs: 0,
    functionCosts: {},
    counters: {},
    ipc: { calls: 0, totalMs: 0, byChannel: {} },
    keystrokes: { commitMs: [], paintMs: [] },
  });
  phase = blank('bootstrap');

  const component = name =>
    (phase.components[name] ||= { renders: 0, commits: 0, actualMs: 0, mountMs: 0, maxCommitMs: 0 });

  const bump = (name, delta = 1) => {
    phase.counters[name] = (phase.counters[name] || 0) + delta;
  };

  window.__vompSpeed = {
    reset(label) {
      phase = blank(label);
      previousFrame = undefined;
      activeKey = null;
    },
    read() {
      return { ...phase, wallMs: performance.now() - phase.startedAt, visibility: document.visibilityState };
    },
    reactEvidence() {
      return {
        renderers: rendererEvidence,
        rootModes: [...rootModes],
        strictMode: [...rootModes].some(mode => (mode & 24) !== 0),
        componentDurations: production
          ? 'unavailable: ordinary production React, no Profiler transform'
          : 'development Profiler',
        subscriberInstrumentation: !production,
      };
    },
    render(name) {
      if (!production) component(name).renders++;
    },
    delivery(lagMs) {
      phase.deliveryLagMs.push(lagMs);
    },
    profile(name, kind, ms) {
      if (production) return;
      const before = performance.now();
      const item = component(name);
      item.commits++;
      item.actualMs += ms;
      if (kind === 'mount') item.mountMs += ms;
      item.maxCommitMs = Math.max(item.maxCommitMs, ms);
      phase.probeMs += performance.now() - before;
    },
    frame(kind, ms, subscribers) {
      phase.updates++;
      phase.frameKinds[kind] = (phase.frameKinds[kind] || 0) + 1;
      if (!production) phase.notifications += subscribers;
      const cost = (phase.functionCosts['GuestClient.applyFrameForTest'] ||= { calls: 0, ms: 0 });
      cost.calls++;
      cost.ms += ms;
    },
    cost(name, ms) {
      const cost = (phase.functionCosts[name] ||= { calls: 0, ms: 0 });
      cost.calls++;
      cost.ms += ms;
    },
    notify(count) {
      if (production) return;
      phase.notifications += count;
      phase.subscriberCounts?.push(count);
    },
    count(name, delta = 1) {
      bump(name, delta);
    },
    ipc(channel, ms) {
      phase.ipc.calls++;
      phase.ipc.totalMs += ms;
      const bucket = (phase.ipc.byChannel[channel] ||= { calls: 0, ms: 0 });
      bucket.calls++;
      bucket.ms += ms;
    },
    trackKeys(enabled) {
      keyTracking = Boolean(enabled);
      activeKey = null;
    },
  };

  let rendererId = 0;
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers: new Map(),
    inject(renderer) {
      const id = ++rendererId;
      this.renderers.set(id, renderer);
      rendererEvidence.push({
        version: renderer.version,
        bundleType: renderer.bundleType,
        packageName: renderer.rendererPackageName,
      });
      return id;
    },
    onCommitFiberRoot(_id, root) {
      phase.commits++;
      rootModes.add(root.current.mode);
      if (!production) phase.reactMs += root.current.actualDuration || 0;
      if (activeKey) activeKey.lastCommitAt = performance.now();
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
  };

  // Guarded browser API counters for F-04, F-05, F-08, and F-11 hot paths.
  if (typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D.prototype?.getImageData) {
    const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
      bump('Canvas2D.getImageData');
      return origGetImageData.apply(this, args);
    };
  }

  if (typeof Document !== 'undefined' && Document.prototype?.elementFromPoint) {
    const origElementFromPoint = Document.prototype.elementFromPoint;
    Document.prototype.elementFromPoint = function (...args) {
      bump('Document.elementFromPoint');
      return origElementFromPoint.apply(this, args);
    };
  }

  if (typeof Storage !== 'undefined' && Storage.prototype?.setItem) {
    const origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === window.localStorage) {
        bump('Storage.setItem');
        bump('Storage.setItemBytes', String(value).length);
      }
      return origSetItem.call(this, key, value);
    };
  }

  if (typeof SubtleCrypto !== 'undefined' && SubtleCrypto.prototype) {
    if (SubtleCrypto.prototype.decrypt) {
      const origDecrypt = SubtleCrypto.prototype.decrypt;
      SubtleCrypto.prototype.decrypt = function (...args) {
        bump('SubtleCrypto.decrypt');
        return origDecrypt.apply(this, args);
      };
    }
    if (SubtleCrypto.prototype.encrypt) {
      const origEncrypt = SubtleCrypto.prototype.encrypt;
      SubtleCrypto.prototype.encrypt = function (...args) {
        bump('SubtleCrypto.encrypt');
        return origEncrypt.apply(this, args);
      };
    }
  }

  if (typeof Element !== 'undefined' && Element.prototype) {
    const scrollHeightDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
    if (scrollHeightDesc?.get && scrollHeightDesc.configurable) {
      Object.defineProperty(Element.prototype, 'scrollHeight', {
        configurable: true,
        enumerable: scrollHeightDesc.enumerable,
        get() {
          if (this instanceof HTMLTextAreaElement) bump('Textarea.scrollHeight');
          return scrollHeightDesc.get.call(this);
        },
      });
    }
  }

  if (typeof HTMLElement !== 'undefined' && HTMLElement.prototype) {
    const styleDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'style');
    if (styleDesc?.get && styleDesc.configurable) {
      const styleProxies = new WeakMap();
      Object.defineProperty(HTMLElement.prototype, 'style', {
        configurable: true,
        enumerable: styleDesc.enumerable,
        get() {
          const raw = styleDesc.get.call(this);
          if (!(this instanceof HTMLTextAreaElement) || !raw) return raw;
          let wrapped = styleProxies.get(raw);
          if (!wrapped) {
            wrapped = new Proxy(raw, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
              set(target, prop, value) {
                if (prop === 'height' && (value === '0px' || value === '0')) {
                  bump('Style.heightZeroWrites');
                }
                return Reflect.set(target, prop, value, target);
              },
            });
            styleProxies.set(raw, wrapped);
          }
          return wrapped;
        },
        set: styleDesc.set,
      });
    }
  }

  if (typeof CSSStyleDeclaration !== 'undefined' && CSSStyleDeclaration.prototype?.setProperty) {
    const origSetProperty = CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty = function (prop, value, priority) {
      if (prop === 'height' && (value === '0px' || value === '0')) {
        bump('Style.heightZeroWrites');
      }
      return origSetProperty.call(this, prop, value, priority);
    };
  }

  // Fallback IPC timing when preload.js did not already wrap window.vomp (never mutates frozen contextBridge).
  if (
    window.vomp &&
    !window.vomp.__speedWrapped &&
    !Object.isFrozen(window.vomp) &&
    Object.getOwnPropertyDescriptor(window.vomp, 'invoke')?.writable
  ) {
    const origInvoke = window.vomp.invoke;
    window.vomp.invoke = async function (channel, ...args) {
      const before = performance.now();
      try {
        return await origInvoke.call(this, channel, ...args);
      } finally {
        window.__vompSpeed?.ipc?.(channel, performance.now() - before);
      }
    };
  }

  // Opt-in per-keystroke commit and paint latency capture.
  window.addEventListener(
    'keydown',
    event => {
      if (!keyTracking || !(event.target instanceof HTMLTextAreaElement)) return;
      const entry = { startedAt: performance.now(), lastCommitAt: null };
      activeKey = entry;
      requestAnimationFrame(() => {
        if (activeKey === entry) activeKey = null;
        phase.keystrokes.paintMs.push(performance.now() - entry.startedAt);
        if (entry.lastCommitAt !== null) {
          phase.keystrokes.commitMs.push(entry.lastCommitAt - entry.startedAt);
        }
      });
    },
    true,
  );

  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
    new PerformanceObserver(list => {
      for (const item of list.getEntries()) {
        if (item.startTime >= phase.startedAt) {
          phase.longTasks.push({ start: item.startTime - phase.startedAt, duration: item.duration });
        }
      }
    }).observe({ type: 'longtask', buffered: false });
  }

  const frame = now => {
    if (previousFrame !== undefined) phase.frames.push(now - previousFrame);
    previousFrame = now;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
})();
