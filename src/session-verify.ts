// Pure session-file integrity check. Returns an array of warning strings;
// callers decide how to surface them (debug log, piUI, diagDump, etc.).
// Extracted from index.ts so tests can import without activating the extension.

import { statSync, readFileSync } from "fs";

export function verifyWrittenSession(jsonlPath: string, expectedSessionId: string, expectedRecordCount: number): string[] {
	const warnings = [];
	let st;
	try {
		st = statSync(jsonlPath);
	} catch (e) {
		warnings.push(`file missing after save — path=${jsonlPath} err=${e.message}`);
		return warnings;
	}
	let content;
	try {
		content = readFileSync(jsonlPath, "utf8");
	} catch (e) {
		warnings.push(`file unreadable — path=${jsonlPath} size=${st.size} err=${e.message}`);
		return warnings;
	}
	const lines = content.split("\n").filter((l) => l.trim().length > 0);
	if (lines.length !== expectedRecordCount) {
		warnings.push(`record count mismatch — expected=${expectedRecordCount} actual=${lines.length} path=${jsonlPath} bytes=${content.length}`);
		return warnings;
	}
	if (lines.length === 0) return warnings;
	try {
		// Always parse the boundary lines to catch truncated/malformed JSONL.
		const firstLineRec = JSON.parse(lines[0]) as Record<string, unknown>;
		const lastLineRec = lines.length > 1 ? JSON.parse(lines[lines.length - 1]) as Record<string, unknown> : firstLineRec;
		const carriesSessionId = (rec: Record<string, unknown>) =>
			"sessionId" in rec || rec.type === "user" || rec.type === "assistant";
		let firstId: unknown;
		let hasFirst = false;
		if (carriesSessionId(firstLineRec)) {
			firstId = firstLineRec.sessionId;
			hasFirst = true;
		} else {
			for (let i = 1; i < lines.length; i++) {
				const rec = JSON.parse(lines[i]) as Record<string, unknown>;
				if (carriesSessionId(rec)) {
					firstId = rec.sessionId;
					hasFirst = true;
					break;
				}
			}
		}
		let lastId: unknown;
		let hasLast = false;
		if (carriesSessionId(lastLineRec)) {
			lastId = lastLineRec.sessionId;
			hasLast = true;
		} else {
			for (let i = lines.length - 2; i >= 0; i--) {
				const rec = JSON.parse(lines[i]) as Record<string, unknown>;
				if (carriesSessionId(rec)) {
					lastId = rec.sessionId;
					hasLast = true;
					break;
				}
			}
		}
		if ((hasFirst && firstId !== expectedSessionId) || (hasLast && lastId !== expectedSessionId)) {
			warnings.push(`sessionId drift — expected=${expectedSessionId} first=${String(firstId)} last=${String(lastId)}`);
		}
	} catch {
		warnings.push(`malformed JSONL — path=${jsonlPath}`);
	}
	return warnings;
}
