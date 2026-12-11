import http from "node:http";
import https from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import type { TLSSocket } from "node:tls";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	ALLOWED_REMOTE_IMAGE_TYPES,
	createSafeLookup,
	fetchRemoteImage,
	isPublicIp,
	MAX_REMOTE_IMAGE_BYTES,
	type RemoteImageDnsLookup,
	type RemoteImageRequestFn,
} from "./remote-image";

// Static self-signed test-only certificate for DNS:images.test (valid 2020-01-01 to 2120-01-01).
// Embedded directly so unit tests stay offline and do not depend on an external openssl binary.
const TEST_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIC5zCCAc+gAwIBAgIUEeJXzU45onvK7txHN1LNN1EadDgwDQYJKoZIhvcNAQEL
BQAwFjEUMBIGA1UEAwwLaW1hZ2VzLnRlc3QwIBcNMjAwMTAxMDAwMDAwWhgPMjEy
MDAxMDEwMDAwMDBaMBYxFDASBgNVBAMMC2ltYWdlcy50ZXN0MIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEAm6SPbfAHmGuWc4Tx2nrlyJ32yyov0vRvozbc
FxKD4V5cp21ppJm6T/ljqfZKLxAvqLFWBvqw1iC2OGO+x3sr2BKATy6xruGxuQb7
qC2A6gyBkT4Oh8rH31+cFCEDgmznTniHgzIfc2GeScTQOfPR98kBxanQsNy0wlq9
mHs/F1XcAFikCX/m8/T6sXgUHF34LAShyKRsG4r3BixTFYx36NDs5eyhikLDPzC2
luxdsvBH9XEhe6o8jEGdwwGpUusLxvU37rX8nZilB0/SI2jS9WRA3zDpFIAWPUHv
7snHaGDnqa1KKfUavPfrISpFCQZZnRy+MC08xuWPUZMeKfCo6wIDAQABoyswKTAP
BgNVHRMBAf8EBTADAQH/MBYGA1UdEQQPMA2CC2ltYWdlcy50ZXN0MA0GCSqGSIb3
DQEBCwUAA4IBAQAakyTItIgeP/Ic7rN0se2L3+8LrrwMqnn4nPwMklR/+a/eCDlW
MAnUH7Ea7j97aDx5RmY0TSGV60NHJlHMHdPgHKAjb0ehTTxNM5jgGCzsVLT1K7B+
KInGBJwKBRNpUmVrfmNrBT7T9q88C7zPeY49ZJxnVWPtxnHFU/taWL0GzbjMyOXg
tVg2hWnWLilje8I1xhsadiamp8X6WSSHaNS4ZTzZQo1yaQlLobMxSMePIBQfRVJy
YcJWufSPqYSYKciEIJGh/EWMvv6/khCYt3XcdVehzv6n/nvig68oo5bqvJRxjZ1i
gNL3djwLDg6omY1lkzlePQ3/BBto2MFhijKO
-----END CERTIFICATE-----`;

const TEST_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCbpI9t8AeYa5Zz
hPHaeuXInfbLKi/S9G+jNtwXEoPhXlynbWmkmbpP+WOp9kovEC+osVYG+rDWILY4
Y77HeyvYEoBPLrGu4bG5BvuoLYDqDIGRPg6HysffX5wUIQOCbOdOeIeDMh9zYZ5J
xNA589H3yQHFqdCw3LTCWr2Yez8XVdwAWKQJf+bz9PqxeBQcXfgsBKHIpGwbivcG
LFMVjHfo0Ozl7KGKQsM/MLaW7F2y8Ef1cSF7qjyMQZ3DAalS6wvG9TfutfydmKUH
T9IjaNL1ZEDfMOkUgBY9Qe/uycdoYOeprUop9Rq89+shKkUJBlmdHL4wLTzG5Y9R
kx4p8KjrAgMBAAECggEACq3xHNaGTDo+9ws4EHPeq3QnTcvFv0sAE/9nfPp2FnMu
lrBmZMxwNnJCw+k/MC6DTqcTDjnfrg74NzNPkQl4ZIQ/I0UYHQtQcgUyzwMxoB2e
kFQ6lAJhJ4hnFxHS11Kt+7o/y3aXe4fHCtcYgI7PKUTfZxberRwKbSGOdoAnv+vh
RyRdHlRn2CtWbEyOAo3qO8/cBuaWpIxYM1sz2i0oqhN2AGGoD22E7Sc3fqhw+8td
wVtEeDsiyIYhDSPRMRnGHB5Kj7wYSjnAl67f3t2SQNzzCCYp5PZxS7Os1VJOvCEz
Hle1Ct+YlgNjMU+eB4BoXCdsrSCeuaVZQP7QQNB2MQKBgQDYsnNI26XYmwnGxsbw
S+m+GD3R9q3OKoReqc2mg3gccRHJtOHu7gPxqC3wA/OKH7THxNVHa0ohOXuWLfxx
mgYUTmTn9gRcKjMgRgmRuayVcy/v6tPYnLDGeFXNvyVMOEqUQv35gTVSMOhtv+oW
RcV75aYcrqPps6VXiQxf0/cquwKBgQC330ZgcYn3ULhZupG8SGN7m8i39ixO1yb7
qXUGnFN7SYNgawsb57Ws+YmHDtpe88YD+ioZQ8HcxxzjsSt0fTTTdcU1R6BdzBR4
ukiVKDaheFgXsoh178mQ6B2aUNytJYVok4a7NOQPFdlbixXYmnyBzSWJKAvVQa6D
kvipxImPkQKBgQCMQfzSlLDk4XzTd0e+szQIwYIKC8N1pRlmeDvO4lt09U6RIw31
64MMAFIzfys8JMeLYgC2KGCj3qP6katLEGmM7Szs4tTxnrLW2d5Jv0dQuGy3umQC
WXEmFS9ca7NFgU3sZuwieZo8p8FZgBWQ8voe9oatG/CmTIvhe6hRwk3CDwKBgC9j
EYYlfMMKQJiPZqO5nDntCiuu+/hNprRRFeHgQ/uQFJWywKgubTnpDbKK92hlNvEr
ddIRDlNR1XYw4NwisIyW235BuWizAcujZrVaKcovc7SXxGdwpuf7ijWNBXJyKxGq
g5yXovboUJ4xGC48kj35muTgNzx8svch14gZKMKhAoGAA3y/pTZDaC7sjuoDE+GX
FbQR6z9YJeUMg59QxKbJFkAeRCJ87Mzcpipasu1o11wOSz0E5uE0kEJ+RSw438Zp
8YFFS38pWD6JPCWVsH0rpCde3waE3zUKpriter7J5S/J9FneXW4i5hqxF7W33bH1
0zc2NwX4+mM2B5+yasb+85w=
-----END PRIVATE KEY-----`;

const PNG_BYTES = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);

function makeRoutedRequest(portForUrl: (url: URL) => number): RemoteImageRequestFn {
	return (url, options, callback) => {
		const origLookup = options.lookup;
		const wrappedLookup: LookupFunction = (hostname, lookupOpts, cb) => {
			if (!origLookup) {
				cb(new Error("Missing safe lookup"), []);
				return;
			}
			origLookup(hostname, lookupOpts, (err, address) => {
				const returnAll = typeof lookupOpts === "object" && lookupOpts !== null && lookupOpts.all === true;
				if (err) {
					cb(err, returnAll ? [] : "");
					return;
				}
				if (Array.isArray(address)) {
					cb(null, [{ address: "127.0.0.1", family: 4 }]);
				} else {
					cb(null, "127.0.0.1", 4);
				}
			});
		};
		const routed = new URL(url.href);
		routed.port = String(portForUrl(url));
		const reqOpts: https.RequestOptions = { ...options, lookup: wrappedLookup };
		return routed.protocol === "https:"
			? https.request(routed, reqOpts, callback)
			: http.request(routed, reqOpts, callback);
	};
}

function listenServer(server: http.Server | https.Server): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			resolve((server.address() as AddressInfo).port);
		});
	});
}

function closeServer(server: http.Server | https.Server): Promise<void> {
	return new Promise(resolve => {
		server.close(() => resolve());
		server.closeAllConnections();
	});
}

describe("isPublicIp", () => {
	it.each([
		// Blocked IPv4 CIDRs and boundaries
		"0.0.0.0",
		"0.255.255.255",
		"10.0.0.0",
		"10.255.255.255",
		"100.64.0.0",
		"100.64.0.1",
		"100.127.255.255",
		"127.0.0.1",
		"127.255.255.254",
		"169.254.0.1",
		"169.254.169.254",
		"172.16.0.0",
		"172.31.255.255",
		"192.0.0.1",
		"192.0.2.1",
		"192.88.99.1",
		"192.168.0.1",
		"192.168.255.255",
		"198.18.0.0",
		"198.19.255.255",
		"198.51.100.1",
		"203.0.113.1",
		"224.0.0.1",
		"239.255.255.255",
		"240.0.0.1",
		"255.255.255.255",
		// Blocked IPv6 CIDRs, mapped/compatible/NAT64/zone IDs, and malformed forms
		"::",
		"::1",
		"[::1]",
		"::ffff:127.0.0.1",
		"::ffff:7f00:1",
		"::FFFF:A9FE:A9FE",
		"0:0:0:0:0:ffff:127.0.0.1",
		"::ffff:93.184.216.34",
		"::127.0.0.1",
		"::7f00:1",
		"64:ff9b::127.0.0.1",
		"64:ff9b::93.184.216.34",
		"64:ff9b:1::1",
		"100::1",
		"fc00::1",
		"fdff::1",
		"fe80::1",
		"fe80::1%eth0",
		"fe80::1%12",
		"2001:4860::1%eth0",
		"fec0::1",
		"ff02::1",
		"2001::1",
		"2001:0:4136:e378:8000:63bf:3fff:fdd2",
		"2001:2::1",
		"2001:10::1",
		"2001:20::1",
		"2001:1ff::1",
		"2001:db8::1",
		"2002:7f00:1::1",
		"3ffe::1",
		"3fff::1",
		"3fff:0fff::1",
		"",
		"not-an-ip",
		"0177.0.0.1",
		"1::2::3",
		"1:2:3:4::5:6:7:8",
	])("rejects non-public or invalid IP %s", ip => {
		expect(isPublicIp(ip)).toBe(false);
	});

	it.each([
		// Public IPv4 immediately adjacent to blocked CIDRs and well-known public IPs
		"1.1.1.1",
		"9.255.255.255",
		"11.0.0.0",
		"93.184.216.34",
		"100.63.255.255",
		"100.128.0.0",
		"169.253.255.255",
		"169.255.0.0",
		"172.15.255.255",
		"172.32.0.0",
		"192.0.1.1",
		"192.167.255.255",
		"192.169.0.1",
		"198.17.255.255",
		"198.20.0.0",
		"223.255.255.255",
		// Public IPv6 Global Unicast addresses outside blocked subsets
		"2001:200::1",
		"2001:4860:4860::8888",
		"2606:2800:220:1:248:1893:25c8:1946",
		"2606:4700:4700::1111",
		"3fff:1000::1",
	])("accepts public IP %s", ip => {
		expect(isPublicIp(ip)).toBe(true);
	});
});

describe("createSafeLookup", () => {
	it("supports both options.all and single-address lookup modes and fails closed on private or empty DNS", async () => {
		const publicLookup = createSafeLookup(async () => [{ address: "93.184.216.34", family: 4 }]);
		const allResult = await new Promise<unknown>((resolve, reject) => {
			publicLookup("images.test", { all: true }, (err, addresses) => (err ? reject(err) : resolve(addresses)));
		});
		expect(allResult).toEqual([{ address: "93.184.216.34", family: 4 }]);

		const singleResult = await new Promise<{ address: unknown; family: unknown }>((resolve, reject) => {
			publicLookup("images.test", {}, (err, address, family) => (err ? reject(err) : resolve({ address, family })));
		});
		expect(singleResult).toEqual({ address: "93.184.216.34", family: 4 });

		const mixedLookup = createSafeLookup(async () => [
			{ address: "93.184.216.34", family: 4 },
			{ address: "127.0.0.1", family: 4 },
		]);
		await expect(
			new Promise((resolve, reject) => {
				mixedLookup("rebind.test", { all: true }, (err, addresses) => (err ? reject(err) : resolve(addresses)));
			}),
		).rejects.toThrow(/private or reserved/i);

		const emptyLookup = createSafeLookup(async () => []);
		await expect(
			new Promise((resolve, reject) => {
				emptyLookup("empty.test", { all: true }, (err, addresses) => (err ? reject(err) : resolve(addresses)));
			}),
		).rejects.toThrow(/Could not resolve/i);
	});
});

describe("fetchRemoteImage", () => {
	let canaryHits = 0;
	let canaryServer: http.Server;
	let canaryPort = 0;

	let httpServer: http.Server;
	let httpPort = 0;
	let httpsServer: https.Server;
	let httpsPort = 0;

	let lastTlsSni: string | false | undefined;
	let lastHeaders: http.IncomingHttpHeaders = {};
	let hugeAbortedEarly = false;

	const publicDns: RemoteImageDnsLookup = async hostname => {
		if (hostname === "rebind.test") return [{ address: "127.0.0.1", family: 4 }];
		if (hostname === "rebind-v6.test") return [{ address: "::1", family: 6 }];
		if (hostname === "rebind-mapped.test") return [{ address: "::ffff:127.0.0.1", family: 6 }];
		if (hostname === "rebind-scoped.test") return [{ address: "fe80::1%eth0", family: 6 }];
		if (hostname === "mixed.test") {
			return [
				{ address: "93.184.216.34", family: 4 },
				{ address: "::1", family: 6 },
			];
		}
		if (hostname === "empty.test") return [];
		return [{ address: "93.184.216.34", family: 4 }];
	};

	function handleMockRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
		lastHeaders = req.headers;
		const tlsSock = req.socket as TLSSocket;
		lastTlsSni = typeof tlsSock.servername === "string" || tlsSock.servername === false ? tlsSock.servername : undefined;
		const urlPath = req.url ?? "/";

		if (urlPath === "/ok.png") {
			res.writeHead(200, { "content-type": "image/png; charset=binary" });
			res.end(PNG_BYTES);
			return;
		}
		if (urlPath.startsWith("/mime/")) {
			const mime = decodeURIComponent(urlPath.slice("/mime/".length));
			res.writeHead(200, { "content-type": mime });
			res.end(PNG_BYTES);
			return;
		}
		if (urlPath === "/no-mime") {
			res.writeHead(200);
			res.end(PNG_BYTES);
			return;
		}
		if (urlPath === "/empty.png") {
			res.writeHead(200, { "content-type": "image/png" });
			res.end();
			return;
		}
		if (urlPath === "/huge-header.png") {
			res.writeHead(200, {
				"content-type": "image/png",
				"content-length": String(MAX_REMOTE_IMAGE_BYTES + 1),
			});
			res.end(PNG_BYTES);
			return;
		}
		if (urlPath === "/stream-large.png") {
			hugeAbortedEarly = false;
			res.writeHead(200, { "content-type": "image/png" });
			let sent = 0;
			const chunk = Buffer.alloc(1024, 0x41);
			const timer = setInterval(() => {
				if (res.destroyed || sent >= 20 * 1024) {
					clearInterval(timer);
					if (!res.destroyed) res.end();
					return;
				}
				sent += chunk.byteLength;
				res.write(chunk);
			}, 2);
			req.on("close", () => {
				clearInterval(timer);
				if (sent < 20 * 1024) hugeAbortedEarly = true;
			});
			return;
		}
		if (urlPath === "/gzip-ok.png") {
			const compressed = zlib.gzipSync(PNG_BYTES);
			res.writeHead(200, { "content-type": "image/png", "content-encoding": "gzip" });
			res.end(compressed);
			return;
		}
		if (urlPath === "/gzip-bomb.png") {
			const huge = Buffer.alloc(4096, 0x42);
			const compressed = zlib.gzipSync(huge);
			res.writeHead(200, { "content-type": "image/png", "content-encoding": "gzip" });
			res.end(compressed);
			return;
		}
		if (urlPath === "/bad-encoding.png") {
			res.writeHead(200, { "content-type": "image/png", "content-encoding": "gzip, br" });
			res.end(PNG_BYTES);
			return;
		}
		if (urlPath === "/truncated.png") {
			res.writeHead(200, { "content-type": "image/png", "content-length": "1000" });
			res.write(PNG_BYTES);
			res.socket?.destroy();
			return;
		}
		if (urlPath === "/stall-headers.png") {
			// Intentionally never responds until client aborts.
			return;
		}
		if (urlPath === "/stall-body.png") {
			res.writeHead(200, { "content-type": "image/png" });
			res.write(PNG_BYTES);
			return;
		}
		if (urlPath === "/upgrade") {
			res.writeHead(302, { location: "https://images.test/mime/image%2Fjpg" });
			res.end();
			return;
		}
		if (urlPath === "/relative") {
			res.writeHead(302, { location: "/ok.png" });
			res.end();
			return;
		}
		if (urlPath === "/downgrade") {
			res.writeHead(302, { location: "http://images.test/ok.png" });
			res.end();
			return;
		}
		if (urlPath === "/redirect-canary") {
			res.writeHead(302, { location: `http://127.0.0.1:${canaryPort}/pwn.png` });
			res.end();
			return;
		}
		if (urlPath === "/redirect-imds") {
			res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
			res.end();
			return;
		}
		if (urlPath === "/redirect-v6mapped") {
			res.writeHead(302, { location: "http://[::ffff:127.0.0.1]/pwn.png" });
			res.end();
			return;
		}
		if (urlPath === "/redirect-proto-relative") {
			res.writeHead(302, { location: `//127.0.0.1:${canaryPort}/pwn.png` });
			res.end();
			return;
		}
		if (urlPath === "/redirect-rebind") {
			res.writeHead(302, { location: "http://rebind.test/ok.png" });
			res.end();
			return;
		}
		if (urlPath === "/redirect-creds") {
			res.writeHead(302, { location: "https://user:pass@images.test/ok.png" });
			res.end();
			return;
		}
		if (urlPath === "/redirect-missing") {
			res.writeHead(302);
			res.end();
			return;
		}
		const hopMatch = /^\/hop\/(\d+)\/(\d+)$/.exec(urlPath);
		if (hopMatch) {
			const current = Number(hopMatch[1]);
			const total = Number(hopMatch[2]);
			if (current < total) {
				res.writeHead(302, { location: `/hop/${current + 1}/${total}` });
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "image/png" });
			res.end(PNG_BYTES);
			return;
		}

		res.writeHead(404);
		res.end("not found");
	}

	beforeAll(async () => {
		canaryServer = http.createServer((_req, res) => {
			canaryHits++;
			res.writeHead(200, { "content-type": "image/png" });
			res.end(PNG_BYTES);
		});
		canaryPort = await listenServer(canaryServer);

		httpServer = http.createServer(handleMockRequest);
		httpPort = await listenServer(httpServer);

		httpsServer = https.createServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM }, handleMockRequest);
		httpsPort = await listenServer(httpsServer);
	});

	afterAll(async () => {
		await Promise.all([closeServer(canaryServer), closeServer(httpServer), closeServer(httpsServer)]);
	});

	const routedRequest = makeRoutedRequest(url => (url.protocol === "https:" ? httpsPort : httpPort));

	it("blocks direct SSRF, localhost, encoded loopback, non-http schemes, credentials, and control chars with zero network hits", async () => {
		canaryHits = 0;
		const blockedUrls = [
			`http://127.0.0.1:${canaryPort}/a.png`,
			`http://127.1:${canaryPort}/a.png`,
			`http://0177.0.0.1:${canaryPort}/a.png`,
			`http://0x7f000001:${canaryPort}/a.png`,
			`http://2130706433:${canaryPort}/a.png`,
			`http://127.0.0.1..:${canaryPort}/a.png`,
			`http://0.0.0.0:${canaryPort}/a.png`,
			`http://localhost:${canaryPort}/a.png`,
			`http://sub.localhost:${canaryPort}/a.png`,
			`http://localhost.:${canaryPort}/a.png`,
			`http://[::1]:${canaryPort}/a.png`,
			`http://[::ffff:127.0.0.1]:${canaryPort}/a.png`,
			`http://[::ffff:7f00:1]:${canaryPort}/a.png`,
			"http://[::ffff:169.254.169.254]/a.png",
			"http://10.0.0.1/a.png",
			"http://172.16.0.1/a.png",
			"http://192.168.1.1/a.png",
			"http://169.254.169.254/latest/meta-data/",
			"http://100.64.0.1/a.png",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"https://user:pass@images.test/a.png",
			"https://user@images.test/a.png",
			"https://:pass@images.test/a.png",
			"https://images.test/\r\nX-Inject: 1",
			"https://images.test/\tfoo.png",
			"https://images.test/\u0000foo.png",
			"https://images.test/\u007ffoo.png",
			"",
			null as unknown as string,
		];

		for (const url of blockedUrls) {
			await expect(fetchRemoteImage(url)).rejects.toThrow();
		}
		expect(canaryHits).toBe(0);
	});

	it("blocks DNS rebinding, private AAAA, IPv4-mapped, scoped IPv6, empty DNS, and mixed public+private DNS answers", async () => {
		for (const host of ["rebind.test", "rebind-v6.test", "rebind-mapped.test", "rebind-scoped.test", "mixed.test", "empty.test"]) {
			await expect(
				fetchRemoteImage(`http://${host}/ok.png`, { dnsLookup: publicDns, request: routedRequest }),
			).rejects.toThrow();
		}
	});

	it("fetches allowed raster MIME types over HTTPS with TLS SNI, X.509 cert verification, and no cookies or referer", async () => {
		expect(ALLOWED_REMOTE_IMAGE_TYPES.has("image/svg+xml")).toBe(false);

		const png = await fetchRemoteImage("https://images.test/ok.png", {
			dnsLookup: publicDns,
			request: routedRequest,
			ca: TEST_CERT_PEM,
		});
		expect(png.mimeType).toBe("image/png");
		expect(Buffer.from(png.bytes)).toEqual(PNG_BYTES);
		expect(png.bytes.buffer.byteLength).toBe(PNG_BYTES.byteLength);
		expect(lastTlsSni).toBe("images.test");
		expect(lastHeaders.cookie).toBeUndefined();
		expect(lastHeaders.referer).toBeUndefined();
		expect(lastHeaders.connection).toBe("close");

		for (const [mime, expected] of [
			["image/png", "image/png"],
			["image/jpeg", "image/jpeg"],
			["image/jpg", "image/jpeg"],
			["image/gif", "image/gif"],
			["image/webp", "image/webp"],
			["image/avif", "image/avif"],
			["image/bmp", "image/bmp"],
			["image/x-icon", "image/x-icon"],
			["image/vnd.microsoft.icon", "image/vnd.microsoft.icon"],
		] as const) {
			const res = await fetchRemoteImage(`https://images.test/mime/${encodeURIComponent(mime)}`, {
				dnsLookup: publicDns,
				request: routedRequest,
				ca: TEST_CERT_PEM,
			});
			expect(res.mimeType).toBe(expected);
		}

		// Mismatched hostname must fail real X.509 SAN validation.
		await expect(
			fetchRemoteImage("https://wrong.test/ok.png", {
				dnsLookup: publicDns,
				request: routedRequest,
				ca: TEST_CERT_PEM,
			}),
		).rejects.toThrow(/altname|certificate|images\.test/i);
	});

	it("rejects remote SVG and non-image MIME types", async () => {
		for (const mime of ["image/svg+xml", "IMAGE/SVG+XML", "image/svg+xml; charset=utf-8", "text/html; charset=utf-8"]) {
			await expect(
				fetchRemoteImage(`https://images.test/mime/${encodeURIComponent(mime)}`, {
					dnsLookup: publicDns,
					request: routedRequest,
					ca: TEST_CERT_PEM,
				}),
			).rejects.toThrow(/supported image type/);
		}
		await expect(
			fetchRemoteImage("https://images.test/no-mime", {
				dnsLookup: publicDns,
				request: routedRequest,
				ca: TEST_CERT_PEM,
			}),
		).rejects.toThrow(/supported image type/);
	});

	it("validates every redirect hop for SSRF, downgrade, credentials, missing location, and redirect count", async () => {
		canaryHits = 0;

		// HTTP -> HTTPS upgrade and relative redirect succeed.
		const upgraded = await fetchRemoteImage("http://images.test/upgrade", {
			dnsLookup: publicDns,
			request: routedRequest,
			ca: TEST_CERT_PEM,
		});
		expect(upgraded.mimeType).toBe("image/jpeg");

		const relative = await fetchRemoteImage("http://images.test/relative", {
			dnsLookup: publicDns,
			request: routedRequest,
		});
		expect(relative.mimeType).toBe("image/png");

		// Exactly 5 redirects allowed; 6 redirects rejected.
		const fiveHops = await fetchRemoteImage("http://images.test/hop/0/5", {
			dnsLookup: publicDns,
			request: routedRequest,
		});
		expect(fiveHops.mimeType).toBe("image/png");

		await expect(
			fetchRemoteImage("http://images.test/hop/0/6", { dnsLookup: publicDns, request: routedRequest }),
		).rejects.toThrow(/too many times/);

		// HTTPS -> HTTP downgrade rejected.
		await expect(
			fetchRemoteImage("https://images.test/downgrade", {
				dnsLookup: publicDns,
				request: routedRequest,
				ca: TEST_CERT_PEM,
			}),
		).rejects.toThrow(/HTTPS to HTTP/);

		// SSRF redirect hops rejected with 0 canary hits.
		for (const path of [
			"/redirect-canary",
			"/redirect-imds",
			"/redirect-v6mapped",
			"/redirect-proto-relative",
			"/redirect-rebind",
			"/redirect-creds",
			"/redirect-missing",
		]) {
			await expect(
				fetchRemoteImage(`http://images.test${path}`, { dnsLookup: publicDns, request: routedRequest }),
			).rejects.toThrow();
		}
		expect(canaryHits).toBe(0);
	});

	it("enforces empty-body, declared Content-Length, streamed byte caps, bounded gzip, truncation, and timeouts", async () => {
		await expect(
			fetchRemoteImage("http://images.test/empty.png", { dnsLookup: publicDns, request: routedRequest }),
		).rejects.toThrow(/empty/);

		await expect(
			fetchRemoteImage("http://images.test/huge-header.png", { dnsLookup: publicDns, request: routedRequest }),
		).rejects.toThrow(/exceeded/);

		await expect(
			fetchRemoteImage("http://images.test/stream-large.png", {
				dnsLookup: publicDns,
				request: routedRequest,
				maxBytes: 2048,
			}),
		).rejects.toThrow(/exceeded 2048 bytes/);
		await new Promise(resolve => setTimeout(resolve, 25));
		expect(hugeAbortedEarly).toBe(true);

		const gzipped = await fetchRemoteImage("http://images.test/gzip-ok.png", {
			dnsLookup: publicDns,
			request: routedRequest,
		});
		expect(Buffer.from(gzipped.bytes)).toEqual(PNG_BYTES);

		await expect(
			fetchRemoteImage("http://images.test/gzip-bomb.png", {
				dnsLookup: publicDns,
				request: routedRequest,
				maxBytes: 256,
			}),
		).rejects.toThrow(/exceeded 256 bytes/);

		await expect(
			fetchRemoteImage("http://images.test/bad-encoding.png", { dnsLookup: publicDns, request: routedRequest }),
		).rejects.toThrow(/unsupported content encoding/i);

		await expect(
			fetchRemoteImage("http://images.test/truncated.png", { dnsLookup: publicDns, request: routedRequest }),
		).rejects.toThrow(/ended before finishing|aborted|ECONNRESET|socket hang up/i);

		await expect(
			fetchRemoteImage("http://images.test/stall-headers.png", {
				dnsLookup: publicDns,
				request: routedRequest,
				timeoutMs: 80,
			}),
		).rejects.toThrow(/timed out/i);

		await expect(
			fetchRemoteImage("http://images.test/stall-body.png", {
				dnsLookup: publicDns,
				request: routedRequest,
				timeoutMs: 80,
			}),
		).rejects.toThrow(/timed out/i);
	});
});
