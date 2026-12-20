import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { agySpawnDetached, killAgyTree } from "./agy-spawn.js";
import { entriesFromRaw, modelsCachePath, readModelsCache, type AgyModelEntry } from "./model-catalog.js";

export * from "./model-catalog.js";

const DISCOVERY_TIMEOUT_MS = 8_000;

/** Stdout ceiling for `agy models`. Real output is a few KB of ASCII slugs;
 *  anything past 1 MiB is a runaway process. Fail closed to "" so the
 *  fallback catalog engages instead of letting the buffer grow without
 *  limit. The check counts decoded string length (UTF-16 code units), not
 *  raw bytes — a deliberate proxy, since the margin between a few KB of
 *  real output and 1 MiB dwarfs any encoding difference. */
export const MODELS_OUTPUT_CAP_BYTES = 1024 * 1024;

/** Spawn a read-only agy listing subcommand and return its raw stdout text.
 *  Returns "" on any failure (non-zero exit, spawn error, watchdog timeout,
 *  or output cap). Bounded by timeoutMs (default DISCOVERY_TIMEOUT_MS) so a
 *  hung agy (auth prompt, network stall) can't block the caller, and by
 *  capBytes (default MODELS_OUTPUT_CAP_BYTES) so a runaway agy can't grow
 *  the buffer without limit. Shared by the model catalog (spawned ONCE per
 *  load, provider + tool catalog), the agent roster, and the quota fetch
 *  (which passes its own 30s budget: /usage answers in ~10s live). */
export async function spawnAgyRaw(
	binary: string,
	args: string[],
	timeoutMs: number = DISCOVERY_TIMEOUT_MS,
	capBytes: number = MODELS_OUTPUT_CAP_BYTES,
): Promise<string> {
	try {
		return await new Promise<string>((resolve, reject) => {
			const proc = spawn(binary, args, {
				stdio: ["ignore", "pipe", "ignore"],
				shell: false,
				detached: agySpawnDetached,
				// win32: prevent conhost flash in console-less hosts (issue #42, @JsonSong89).
				windowsHide: true,
			});
			proc.stdout?.setEncoding("utf8");
			let out = "";
			let done = false;
			let capped = false;
			const finish = (v: string) => {
				if (done) return;
				done = true;
				clearTimeout(watchdog);
				resolve(v);
			};
			proc.stdout?.on("data", (d: string) => {
				if (capped) return;
				if (out.length + d.length > capBytes) {
					capped = true;
					killAgyTree(proc);
					finish("");
					return;
				}
				out += d;
			});
			proc.on("error", (err) => {
				clearTimeout(watchdog);
				reject(err);
			});
			proc.on("close", (code) => finish(code === 0 ? out : ""));
			const watchdog = setTimeout(() => {
				killAgyTree(proc);
				finish("");
			}, timeoutMs);
		});
	} catch {
		return "";
	}
}

/** Spawn `agy models`: the model catalog listing. */
export async function spawnAgyModelsRaw(binary: string): Promise<string> {
	return spawnAgyRaw(binary, ["models"]);
}

// --- catalog cache ----------------------------------------------------------
//
// `agy models` can take seconds (OAuth refresh, cold start) and its output
// rarely changes. We persist it to <agentDir>/antigravity-bridge/models-
// cache.json with a short TTL so reloads serve instantly and only re-spawn in
// the background when stale. Only successful (non-empty) output is cached, so
// a broken agy is never sticky.

export const MODELS_CACHE_TTL_MS = 5 * 60_000;

/** Atomically persist the raw catalog text (temp + rename, mode 0o600).
 *  Best-effort: a write failure just means the next load re-spawns. */
function writeModelsCache(raw: string, cachePath: string = modelsCachePath()): void {
	fs.mkdirSync(path.dirname(cachePath), { recursive: true });
	const tmp = `${cachePath}.${process.pid}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify({ raw, savedAt: Date.now() }, null, 2) + "\n", {
			mode: 0o600,
		});
		fs.renameSync(tmp, cachePath);
	} catch {
		try {
			fs.unlinkSync(tmp);
		} catch {
			/* nothing to clean */
		}
	}
}

/** Fire-and-forget refresh of the models cache. Called on a stale-cache load so
 *  the next load sees fresh data without this one having to wait on agy. */
export function refreshModelsInBackground(
	binary: string,
	cachePath: string = modelsCachePath(),
): void {
	void spawnAgyModelsRaw(binary)
		.then((raw) => {
			if (raw) writeModelsCache(raw, cachePath);
		})
		.catch(() => {
			/* best effort: leave the stale cache in place */
		});
}

/** Load the raw `agy models` text for catalog derivation, optimized for load
 *  time:
 *    - Fresh cache (< MODELS_CACHE_TTL_MS): return it, no spawn.
 *    - Stale cache (>= TTL): return it instantly, refresh in the background.
 *    - No cache: spawn once (blocks), persist. First-ever load only.
 *
 *  pi registers providers with a static model list, so a background refresh only
 *  updates the cache for the NEXT load; the current session keeps whatever this
 *  returned. The provider falls back to FALLBACK_MODELS when the raw yields no
 *  Gemini entries (agy missing/auth-failed). */
export async function loadModelCatalogRaw(
	binary: string,
	cachePath: string = modelsCachePath(),
): Promise<string> {
	const cache = readModelsCache(cachePath);
	if (cache) {
		if (Date.now() - cache.savedAt < MODELS_CACHE_TTL_MS) return cache.raw;
		refreshModelsInBackground(binary, cachePath);
		return cache.raw;
	}
	// No cache: populate it. Blocks once; later loads hit the cache above.
	const raw = await spawnAgyModelsRaw(binary);
	if (raw) writeModelsCache(raw, cachePath);
	return raw;
}

/** Run `agy models`, return parsed model entries. Returns [] on any failure
 *  (non-fatal  -  the provider falls back to a hardcoded set). */
export async function discoverAgyModels(binary: string): Promise<AgyModelEntry[]> {
	return entriesFromRaw(await spawnAgyModelsRaw(binary));
}
