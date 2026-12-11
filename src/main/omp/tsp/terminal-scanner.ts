/**
 * Lightweight stateful byte scanner for non-TSP terminal bytes emitted alongside TSP APC frames.
 * Replaces `@xterm/headless` on TSP-only hosts: parses chunk-split OSC 7501 status updates and
 * answers standard terminal capability/status probes (DA1 and DSR) through `TspSession.terminalReply`.
 */

export const MAX_OSC_7501_BYTES = 4096;
export const DA1_REPLY = "\x1b[?62;22c";
export const DSR_CURSOR_REPLY = "\x1b[1;1R";
export const DSR_STATUS_REPLY = "\x1b[0n";

const MAX_CSI_BYTES = 32;
const OSC_7501_CODE = "7501";

type ScannerState = "ground" | "esc" | "csi" | "osc-code" | "osc-7501" | "osc-7501-esc" | "osc-ignore";

export interface TerminalScannerCallbacks {
	onOsc7501(body: string): void;
	onTerminalReply(reply: string): void;
}

export class TerminalScanner {
	readonly #onOsc7501: (body: string) => void;
	readonly #onTerminalReply: (reply: string) => void;
	#state: ScannerState = "ground";
	#csi = "";
	#csiOverflow = false;
	#oscCode = "";
	#oscBuffer = new Uint8Array(MAX_OSC_7501_BYTES);
	#oscLength = 0;
	#oscOverflow = false;

	constructor(callbacks: TerminalScannerCallbacks) {
		this.#onOsc7501 = callbacks.onOsc7501;
		this.#onTerminalReply = callbacks.onTerminalReply;
	}

	/** Reset all partial escape state. */
	reset(): void {
		this.#state = "ground";
		this.#csi = "";
		this.#csiOverflow = false;
		this.#oscCode = "";
		this.#oscLength = 0;
		this.#oscOverflow = false;
	}

	/** Scan an arbitrary PTY chunk; escape sequences may split across any byte boundary. */
	push(data: Uint8Array | string): void {
		const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
		for (let index = 0; index < bytes.length; index++) {
			const byte = bytes[index]!;
			switch (this.#state) {
				case "ground":
					if (byte === 0x1b) this.#state = "esc";
					break;

				case "esc":
					this.#handleEsc(byte);
					break;

				case "csi":
					this.#handleCsi(byte);
					break;

				case "osc-code":
					this.#handleOscCode(byte);
					break;

				case "osc-7501":
					if (byte === 0x07) {
						this.#emitOsc7501();
						this.#state = "ground";
					} else if (byte === 0x1b) {
						this.#state = "osc-7501-esc";
					} else if (byte === 0x18 || byte === 0x1a) {
						this.#abortOsc7501();
						this.#state = "ground";
					} else if (!this.#oscOverflow) {
						if (this.#oscLength < MAX_OSC_7501_BYTES) {
							this.#oscBuffer[this.#oscLength++] = byte;
						} else {
							this.#oscOverflow = true;
							this.#oscLength = 0;
						}
					}
					break;

				case "osc-7501-esc":
					if (byte === 0x5c) {
						this.#emitOsc7501();
						this.#state = "ground";
					} else {
						this.#abortOsc7501();
						this.#handleEsc(byte);
					}
					break;

				case "osc-ignore":
					if (byte === 0x07 || byte === 0x18 || byte === 0x1a) {
						this.#state = "ground";
					} else if (byte === 0x1b) {
						// ST (`ESC \`) lands back in ground via #handleEsc; a new CSI/OSC starts immediately.
						this.#state = "esc";
					}
					break;
			}
		}
	}

	#handleEsc(byte: number): void {
		if (byte === 0x5b) {
			this.#csi = "";
			this.#csiOverflow = false;
			this.#state = "csi";
		} else if (byte === 0x5d) {
			this.#oscCode = "";
			this.#state = "osc-code";
		} else if (byte === 0x1b) {
			this.#state = "esc";
		} else {
			this.#state = "ground";
		}
	}

	#handleCsi(byte: number): void {
		if (byte === 0x1b) {
			this.#state = "esc";
			return;
		}
		if (byte === 0x18 || byte === 0x1a) {
			this.#state = "ground";
			return;
		}
		if (byte >= 0x40 && byte <= 0x7e) {
			if (!this.#csiOverflow) {
				const sequence = this.#csi + String.fromCharCode(byte);
				if (sequence === "c" || sequence === "0c") {
					this.#onTerminalReply(DA1_REPLY);
				} else if (sequence === "6n") {
					this.#onTerminalReply(DSR_CURSOR_REPLY);
				} else if (sequence === "5n") {
					this.#onTerminalReply(DSR_STATUS_REPLY);
				}
			}
			this.#state = "ground";
			return;
		}
		if (byte >= 0x20 && byte <= 0x3f) {
			if (!this.#csiOverflow) {
				if (this.#csi.length < MAX_CSI_BYTES) this.#csi += String.fromCharCode(byte);
				else this.#csiOverflow = true;
			}
			return;
		}
		if (byte >= 0x7f) {
			this.#state = "ground";
		}
	}

	#handleOscCode(byte: number): void {
		if (byte >= 0x30 && byte <= 0x39) {
			if (this.#oscCode.length < 8) this.#oscCode += String.fromCharCode(byte);
			return;
		}
		if (byte === 0x3b) {
			if (this.#oscCode === OSC_7501_CODE) {
				this.#oscLength = 0;
				this.#oscOverflow = false;
				this.#state = "osc-7501";
			} else {
				this.#state = "osc-ignore";
			}
			return;
		}
		if (byte === 0x07 || byte === 0x18 || byte === 0x1a) {
			this.#state = "ground";
			return;
		}
		if (byte === 0x1b) {
			this.#state = "esc";
			return;
		}
		this.#state = "osc-ignore";
	}

	#emitOsc7501(): void {
		const overflow = this.#oscOverflow;
		const length = this.#oscLength;
		this.#oscLength = 0;
		this.#oscOverflow = false;
		if (overflow) return;
		this.#onOsc7501(Buffer.from(this.#oscBuffer.buffer, this.#oscBuffer.byteOffset, length).toString("utf8"));
	}

	#abortOsc7501(): void {
		this.#oscLength = 0;
		this.#oscOverflow = false;
	}
}
