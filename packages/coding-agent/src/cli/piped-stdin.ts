/** Longest prompt read from piped stdin, in UTF-16 code units (64 MB of ASCII). */
export const MAX_PIPED_STDIN_LENGTH = 64 * 1024 * 1024;

/** The stream a prompt is piped through: `process.stdin` outside tests. */
export interface PipedInput {
	readonly isTTY?: boolean;
	setEncoding(encoding: BufferEncoding): unknown;
	on(event: "data", listener: (chunk: string) => void): unknown;
	on(event: "end", listener: () => void): unknown;
	off(event: "data", listener: (chunk: string) => void): unknown;
	pause(): unknown;
	resume(): unknown;
}

/**
 * Read a prompt piped to stdin. Resolves undefined when stdin is a terminal (interactive) or the input is blank.
 * Input longer than `maxLength` rejects at once and stops reading, instead of holding the whole stream in memory.
 */
export function readPipedStdin(
	stdin: PipedInput = process.stdin,
	maxLength = MAX_PIPED_STDIN_LENGTH,
): Promise<string | undefined> {
	if (stdin.isTTY) return Promise.resolve(undefined);
	return new Promise((resolve, reject) => {
		const chunks: string[] = [];
		let length = 0;
		stdin.setEncoding("utf8");
		const onData = (chunk: string) => {
			length += chunk.length;
			if (length > maxLength) {
				stdin.off("data", onData);
				stdin.pause();
				reject(
					new Error(
						`Piped input is larger than ${describeLength(maxLength)}. Save it to a file and ask nek to read the file instead.`,
					),
				);
				return;
			}
			chunks.push(chunk);
		};
		stdin.on("data", onData);
		stdin.on("end", () => {
			resolve(chunks.join("").trim() || undefined);
		});
		stdin.resume();
	});
}

function describeLength(length: number): string {
	const mb = 1024 * 1024;
	return length % mb === 0 ? `${length / mb} MB` : `${length} characters`;
}
