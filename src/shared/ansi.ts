/** CSI sequences plus BEL-terminated and ST-terminated OSC escape sequences. */
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_ESCAPE_RE, "");
}
