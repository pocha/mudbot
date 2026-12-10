const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs').promises;
const { rmSync } = require('fs');
const crypto = require('crypto');
const { proxyConfPath, encryptData, decryptData } = require('./userService');
const proxyRelayManager = require('./proxyRelayManager');
const usageService = require('./usageService');
const { errorOnTimeout, withErrorOnTimeout } = require('./helpers/errorOnTimeout');
const { logCheckpoint } = require('./helpers/debugLog');
const errorHandling = require('./helpers/errorHandling');
const { isDuplicateMessage } = require('./helpers/messageSimilarity');
const {
  DEVICE_UNLINKED,
  PROXY_UNREACHABLE,
  RECIPIENT_NOT_ON_WHATSAPP,
  TIMED_OUT,
  UNEXPECTED_CLOSURE
} = errorHandling;

const CONFIG = {
  MUDSLIDE_PATH: process.env.MUDSLIDE_PATH || 'mudslide',
  PROXYCHAINS_PATH: process.env.PROXYCHAINS_PATH || '',
  USERS_DIR: path.join(__dirname, '..', 'users')
};

// Tracks the active mudslide login process per user, so the post-scan keypress can be sent and an unscanned session gets reaped after LOGIN_REAP_MS.
const loginProcs = new Map();
const LOGIN_REAP_MS = 2 * 60 * 1000;

// Per-user operation queue — ensures only one mudslide command runs at a time per user.
const userQueue = {};
const userQueueDepth = {};
// Whether withSession currently holds a relay acquisition for a user, so it's acquired once per batch and reused, not once per queued op.
const relayHeld = {};

// Watchdog ceiling for the tar spawns — a tar of the small credential folder is pure local disk I/O, so this only exists as a backstop against a wedged spawn, not an expected duration.
const DECRYPT_TIMEOUT_MS = 3000;
const ENCRYPT_TIMEOUT_MS = 3000;

// The one shared ceiling for every public API call in this file — matches mudslide's own unmodified internal --timeout watchdog default.
const OPERATION_TIMEOUT_MS = 60000;

// withSession's own last-resort queue-advance backstop (see withSession's comment) — kept a healthy margin above OPERATION_TIMEOUT_MS so it only ever fires once doWork()'s own inner errorOnTimeout would already have given up, never racing ahead of it.
const QUEUE_ADVANCE_TIMEOUT_MS = OPERATION_TIMEOUT_MS + 15000;

// Margin subtracted from the inner mudslide/curl spawn's budget (see spawnBudget) so its real proc.kill() always wins the race against the outer errorOnTimeout's fake one, which starts its clock earlier and has no process handle of its own to kill.
const SPAWN_TIMEOUT_MARGIN_MS = 8000;
function spawnBudget(startedAt) {
  return Math.max(OPERATION_TIMEOUT_MS - (Date.now() - startedAt) - SPAWN_TIMEOUT_MARGIN_MS, 5000);
}

// Baileys' own connect/query timeouts passed via mudslide's --connect-timeout/--query-timeout — both stay under OPERATION_TIMEOUT_MS so mudslide's own timeout handling gets a chance to produce a real diagnostic before our outer kill does. Query timeout is sized off real round-trip samples over our residential proxy (500-1450ms observed, 5s leaves ~3-4x headroom); every query (device-list usync, live-check's onWhatsApp, prekey/session fetches) happens before the message is actually written to the wire, so failing fast here is safe, not ambiguous. Connect timeout has no equivalent real data behind it yet — mudslide's own unmodified 3000ms default was previously found too tight for this proxy, so 2000ms is a deliberate bet, not a measured value.
const MUDSLIDE_CONNECT_TIMEOUT_MS = 2000;
const MUDSLIDE_QUERY_TIMEOUT_MS = 5000;
// getGroups' groupFetchAllParticipating() bundles every group's full participant list into one IQ response — accounts in many groups routinely blow past the 5s default, so it gets its own, longer budget (see runMudslide's queryTimeoutMs option).
const MUDSLIDE_GROUPS_QUERY_TIMEOUT_MS = 20000;

// Exact text our mudslide fork prints when Baileys itself reports a loggedOut disconnect (e.g. during `me`) — real, captured process output, genuinely detected here, distinct from the two places elsewhere in this file that self-assign 'device_unlinked' directly (the local-file pre-check, and the NOT_REGISTERED_MARKER remap below) without mudslide ever printing this text.
const DEVICE_UNLINKED_MARKER = 'Device unlinked from WhatsApp';

// Baileys' own socket.js prints this (not mudslide) when the local creds.me is missing, and starts a fresh QR-pairing handshake instead of failing fast — same underlying condition as a confirmed device-unlink (session needs re-linking), so it's collapsed into that same reason rather than tracked separately.
const NOT_REGISTERED_MARKER = 'not logged in, attempting registration';

// Exact text mudslide's --live-check prints before exiting when the recipient isn't registered on WhatsApp at all — real, captured process output, same as NOT_REGISTERED_MARKER above.
const RECIPIENT_NOT_ON_WHATSAPP_MARKER = 'Recipient does not exist on WhatsApp';

// Exact text mudslide prints when connection.update fires 'close' for any reason other than a confirmed device-unlink — e.g. a proxy that can't route to WhatsApp at all. Also real, captured process output.
const CONNECTION_CLOSED_MARKER = 'Connection closed unexpectedly';

// Exact text mudslide prints right after socket.sendMessage resolves — if our own timeout kills the process during its post-send grace wait, this confirms the send already succeeded and shouldn't be discarded.
const SEND_SUCCESS_MARKER = 'Done';

// Substring of the message *we* construct in spawnWithTimeout/withSession's own timeout races (`${bin} timed out after ${timeoutMs}ms`, `${action} timed out after ${operationTimeoutMs}ms`) — never something Baileys/mudslide itself prints, so this is a self-assigned label, not a real marker.
const TIMED_OUT_LABEL = 'timed out';

// Our own diagnostic text, used by diagnoseConnectivityFailure as the whole
// message once an active probe (checkProxyReachable) has confirmed the proxy
// itself, not anything else, was the cause — the underlying raw error (e.g.
// "Connection closed unexpectedly") is deliberately dropped here, since the
// proxy being unreachable is the actual, complete explanation; it still
// survives separately in mudslide-debug.log via err.partialOutput. Never
// printed by Baileys/mudslide — kept only for the operator email's content,
// not for re-detection (the reason is already known at this point).
const PROXY_UNREACHABLE_LABEL = 'Residential proxy is not reachable — likely a bad or expired sticky IP, contact the Watobot owner if this happens repeatedly so that your IP could be updated.';

function mudslideEncFile(userDir) {
  return path.join(CONFIG.USERS_DIR, userDir, '.mudslide.enc');
}

function mudslideDir(userDir) {
  return path.join(CONFIG.USERS_DIR, userDir, '.mudslide');
}

function tempDir(userDir) {
  return path.join('/tmp', `mudbot-${userDir}`);
}

async function isLoggedIn(userDir) {
  try { await fs.access(mudslideEncFile(userDir)); return true; } catch { return false; }
}

// Tar .mudslide, AES-256 encrypt with sha256(token), write .mudslide.enc — fromDir omitted tars from users/<userDir>/ and deletes the plaintext dir (post-QR-scan case), or pass tempDir(userDir) to tar from /tmp (post-send/groups case, cleanupTemp handles deletion).
async function encryptMudslideCache(userDir, token, fromDir = null) {
  const cwd = fromDir || path.join(CONFIG.USERS_DIR, userDir);
  const key = crypto.createHash('sha256').update(token).digest();

  await logCheckpoint(userDir, 'starting tar (encrypt)...');
  // A timed-out/incomplete tar must never be written to .mudslide.enc (would corrupt the previously-good credential), so just let it throw and leave .mudslide.enc untouched.
  const tarBuffer = await spawnWithTimeout('tar', ['-czf', '-', '.mudslide'], ENCRYPT_TIMEOUT_MS, { cwd });
  await logCheckpoint(userDir, 'tar done, encrypting...');

  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(tarBuffer), cipher.final()]);
  await fs.writeFile(mudslideEncFile(userDir), Buffer.concat([iv, encrypted]));

  if (!fromDir) {
    await fs.rm(mudslideDir(userDir), { recursive: true, force: true });
  }
  await logCheckpoint(userDir, 'encrypt done');
}

// Decrypt .mudslide.enc → /tmp/mudbot-<userDir>/.mudslide, return that path (reused as-is if a prior op in the same queue batch already decrypted it).
async function decryptMudslideToTemp(userDir, token) {
  const tmp = tempDir(userDir);
  const credPath = path.join(tmp, '.mudslide');
  try {
    await fs.access(credPath);
    return credPath;  // already decrypted by an earlier op in this batch
  } catch {}

  await logCheckpoint(userDir, 'reading + decrypting...');
  const data = await fs.readFile(mudslideEncFile(userDir));
  const iv = data.slice(0, 16);
  const encrypted = data.slice(16);

  const key = crypto.createHash('sha256').update(token).digest();
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  const tarBuffer = Buffer.concat([decipher.update(encrypted), decipher.final()]);

  await fs.mkdir(tmp, { recursive: true });

  try {
    await logCheckpoint(userDir, 'starting tar extract (decrypt)...');
    await spawnWithTimeout('tar', ['-xzf', '-', '-C', tmp], DECRYPT_TIMEOUT_MS, { input: tarBuffer });
  } catch (err) {
    // Extraction failed partway — discard the possibly-corrupt temp dir rather than let the reuse check above treat it as valid later.
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  await logCheckpoint(userDir, 'decrypt done');

  return credPath;
}

async function cleanupTemp(userDir) {
  await fs.rm(tempDir(userDir), { recursive: true, force: true });
}


// Standalone connectivity check (acquires/releases its own relay, not part of the per-user queue) — runs mudslide's `me`, purges the local session once a disconnect is confirmed, and returns { connected, phoneNumber }. Gated on the full isWhatsappConnected (not just the raw file check) so a just-scanned-but-not-yet-encrypted session doesn't read as disconnected.
// phoneNumber is scraped from `me`'s own "Current user: <id>" line rather than adding a new output format to the mudslide fork.
const ME_PHONE_NUMBER_RE = /Current user:\s*(\d+):/;

// Routed through withSession (trackUsage: false, not a customer-facing interaction) so it's serialized against every other mudslide op — Baileys allows only one live WebSocket per device identity, and two of these racing get a server-side "stream:error conflict", kicking one out.
async function confirmWhatsappIsActuallyConnected(userDir, token, signal) {
  // No session file at all is the most certain "not connected" case there is — reuse DEVICE_UNLINKED so the frontend shows "Connect WhatsApp" instead of its "we couldn't confirm" warning, which is for genuinely inconclusive checks, not this.
  if (!(await isWhatsappConnected(userDir, token)).loggedIn) {
    return { connected: false, phoneNumber: null, reason: DEVICE_UNLINKED };
  }

  try {
    // signal only gates withSession's own "still queued, caller's gone" early-bail — never forwarded into the actual spawn, since killing a live Baileys connection mid-flight risks discarding session updates the other side already considers delivered.
    const output = await withSession(userDir, token, (credPath, timeoutMs) =>
      runMudslide(['-c', credPath, 'me'], timeoutMs, userDir, token, 'me', 'confirmWhatsappIsActuallyConnected'),
      'confirmWhatsappIsActuallyConnected', {}, false, signal);
    const match = output.match(ME_PHONE_NUMBER_RE);
    return { connected: true, phoneNumber: match ? match[1] : null };
  } catch (err) {
    // Only a confirmed unlink purges the local session — any other failure (timeout, ambiguous disconnect, proxy hiccup) means the check itself failed, not that the device is still linked, so this must never default to true.
    console.log('DEBUG confirmWhatsappIsActuallyConnected me failed', { userDir, message: err.message });
    err = errorHandling.classify(err, { userDir, token, action: 'confirmWhatsappIsActuallyConnected' });
    if (err.reason === DEVICE_UNLINKED) {
      await purgeMudslideCache(userDir, 'device unlinked — confirmed via me check').catch(() => {});
      return { connected: false, phoneNumber: null, reason: DEVICE_UNLINKED };
    }
    if (err.reason === PROXY_UNREACHABLE) {
      return { connected: false, phoneNumber: null, reason: PROXY_UNREACHABLE };
    }
    // Anything else (including TIMED_OUT or unclassified) is unrecognized enough to propagate, so callers' own catch blocks (500 + admin email) run, instead of silently reporting "not connected" for a failure we can't actually explain.
    throw err;
  }
}

// Queues fn(credPath) for the user so ops run strictly sequentially — acquires the relay and decrypts once per batch (reused by later ops), releases/encrypts only after the last queued op finishes. signal is threaded down to fn's own spawn so an abandoned request can kill its real child process, and is also checked here since a call queued long enough behind others can find its own caller already gone by the time its turn comes. operationTimeoutMs/queueAdvanceTimeoutMs default to their real production constants for every real caller — both are independently overridable only so test/mudslideService.queueHang.test.js can prove the queue-advance backstop's behavior without a real 75-second wait.
function withSession(userDir, token, fn, action = 'unknown', meta = {}, trackUsage = true, signal, operationTimeoutMs = OPERATION_TIMEOUT_MS, queueAdvanceTimeoutMs = QUEUE_ADVANCE_TIMEOUT_MS) {
  userQueueDepth[userDir] = (userQueueDepth[userDir] || 0) + 1;

  const run = async () => {
    let succeeded = false;
    let errMsg = null;
    const startedAt = Date.now();

    const doWork = async () => {
      if (signal?.aborted) throw new Error('Request was aborted before this op started');
      // A previous op may have already purged a device-unlinked session — fail clearly here rather than with a raw ENOENT from decrypt. Tagged directly since there's nothing to detect — we already know the reason.
      if (!(await isLoggedIn(userDir))) {
        const err = new Error('Device is not linked to WhatsApp');
        err.reason = DEVICE_UNLINKED;
        throw err;
      }
      if (!relayHeld[userDir]) {
        await proxyRelayManager.acquireRelay(userDir, token);
        relayHeld[userDir] = true;
      }
      const credPath = await decryptMudslideToTemp(userDir, token);
      // fn gets whatever's left of this batch's budget (minus a margin), not the full OPERATION_TIMEOUT_MS again — see spawnBudget().
      const result = await fn(credPath, spawnBudget(startedAt), signal);
      await encryptMudslideCache(userDir, token, tempDir(userDir));
      return result;
    };

    try {
      const result = await errorOnTimeout(doWork(), operationTimeoutMs, `${action} timed out after ${operationTimeoutMs}ms`);
      succeeded = true;
      return result;
    } catch (err) {
      // proxyRelayManager bridges a relay-level failure (e.g. dead upstream) that can't naturally bubble up here — prefer that specific diagnostic over whatever runMudslide's own catch already produced, when one was recorded moments ago. A relay error IS a proxy-unreachable condition directly, no need for runMudslide's own (expensive) probe-based diagnosis.
      const relayError = proxyRelayManager.takeLastRelayError(userDir);
      let reason;
      if (relayError) {
        err.message = relayError;
        reason = PROXY_UNREACHABLE;
      }
      errMsg = err.message;
      if (relayHeld[userDir]) {
        relayHeld[userDir] = false;
        await proxyRelayManager.releaseRelay(userDir).catch(() => {});
      }
      await cleanupTemp(userDir).catch(() => {});
      // classify() is idempotent — a no-op if this error already carries a reason (doWork()'s own
      // pre-check, or runMudslide's own detection). Only the outer errorOnTimeout race's own
      // generic timeout (a fresh Error with nothing tagged yet) needs detecting here.
      if (!reason && typeof err.message === 'string' && err.message.includes(TIMED_OUT_LABEL)) reason = TIMED_OUT;
      err = errorHandling.classify(err, { userDir, token, action, reason });
      throw err;
    } finally {
      if (trackUsage) await usageService.appendUsageLog(userDir, action, succeeded, errMsg, meta, token);
      userQueueDepth[userDir]--;
      if (userQueueDepth[userDir] === 0) {
        await cleanupTemp(userDir);
        if (relayHeld[userDir]) {
          await proxyRelayManager.releaseRelay(userDir);
          relayHeld[userDir] = false;
        }
      }
    }
  };
  const prev = userQueue[userDir] || Promise.resolve();
  const started = prev.then(run, run);  // run even if previous op failed — this is the one real execution, whatever the caller below waits on

  // Queue-advancement must never depend on run() (or its own cleanup) actually finishing — a hang anywhere inside it we haven't anticipated would otherwise wedge every future op for this user forever, the same shape as the closeServer incident this is built to prevent. startedSettled distinguishes "run() genuinely finished right around the deadline, its own catch/finally already cleaned up" from "run() is still truly stuck" — only the latter forces anything, and only via synchronous, unconditionally-terminal primitives (forceDropRelay, rmSync, plain flag writes) that can never themselves become the next thing that hangs.
  let startedSettled = false;
  started.then(() => { startedSettled = true; }, () => { startedSettled = true; });

  userQueue[userDir] = Promise.race([
    started.then(() => {}, () => {}),
    new Promise(resolve => setTimeout(() => {
      if (startedSettled) return resolve();
      // The one case this backstop exists for — leave a trace, since nothing
      // else will: run() itself never settled, so its own checkpoints/logs
      // (whatever it got through before wherever it's actually stuck) are
      // the last thing in mudslide-debug.log until this line.
      logCheckpoint(userDir, `${action}: queue-advance backstop fired after ${queueAdvanceTimeoutMs}ms — run() never settled, forcing this user's session state back to clean`).catch(() => {});
      proxyRelayManager.forceDropRelay(userDir);
      relayHeld[userDir] = false;
      userQueueDepth[userDir] = Math.max((userQueueDepth[userDir] || 1) - 1, 0);
      try { rmSync(tempDir(userDir), { recursive: true, force: true }); } catch {}
      resolve();
    }, queueAdvanceTimeoutMs))
  ]);

  return started;
}

const stripProxy = s => s.split('\n').filter(l => !l.trim().startsWith('[proxychains]')).join('\n').trim();

// Matches a raw Baileys/pino trace line (its JSON-formatted "level" field) — mudslide's own
// signale-style lines (e.g. "✖  error  Device unlinked from WhatsApp") never have one, so
// they always survive this filter untouched.
const PINO_LEVEL_RE = /"level":\s*(\d+)/;

// Baileys/libsignal print a failed decrypt of some unrelated incoming message (a status
// broadcast, another participant's device, etc.) straight to stdout/stderr, not through pino —
// harmless background noise it recovers from on its own (it shows up in plenty of otherwise-
// successful sends too), so it never starts with the marker/summary text we actually want kept.
const DECRYPT_NOISE_RE = /^(Failed to decrypt message|Session error:|\s+at\s)/;

// Drops raw Baileys noise (pino trace lines, unrelated decrypt-failure dumps) out of an error
// message before it reaches the operator email or the dashboard's usage log — neither needs
// mudslide's noisy internal chatter to locate what broke, just the actual error text (and, for
// a JS error, its stack). The full, unfiltered output survives separately in mudslide-debug.log
// for real debugging (see appendMudslideDebugLog below), which every caller here still
// populates from the raw output.
function stripBaileysNoise(message) {
  if (typeof message !== 'string') return message;
  return message.split('\n').filter(line => !PINO_LEVEL_RE.test(line) && !DECRYPT_NOISE_RE.test(line)).join('\n').trim();
}

// Spawns bin, collects stdout, and kills + rejects if it doesn't close within timeoutMs — shared by the tar spawns and by runMudslide, so nothing this file spawns can hang the per-user queue forever (real proc.kill() cancellation, unlike errorOnTimeout elsewhere in this file which has no process handle to kill). signal (optional) lets an abandoned request's AbortSignal kill a real child process the same way. killOn (optional): a substring checked against stdout as it streams in — if it ever appears, the process is killed immediately instead of waiting out the full timeout, and the rejection's message is set to that same substring so callers can classify it exactly like a timeout that happened to contain it.
function spawnWithTimeout(bin, args, timeoutMs, { cwd, input, signal, killOn } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { ...(cwd ? { cwd } : {}), ...(signal ? { signal } : {}) });
    const chunks = [];
    let stderr = '';
    let killedEarly = false;

    const timer = setTimeout(() => {
      proc.kill();
      // mudslide prints its success line before its own post-send grace wait — don't discard an already-succeeded send just because we killed the process before it exited on its own.
      const stdout = Buffer.concat(chunks).toString();
      if (stdout.includes(SEND_SUCCESS_MARKER)) {
        resolve(Buffer.concat(chunks));
      } else {
        const err = new Error(`${bin} timed out after ${timeoutMs}ms`);
        // Whatever mudslide printed before we killed it, so a timeout isn't a dead end in the debug log.
        err.partialOutput = stdout;
        reject(err);
      }
    }, timeoutMs);

    proc.stdout.on('data', d => {
      chunks.push(d);
      if (killOn && !killedEarly && Buffer.concat(chunks).toString().includes(killOn)) {
        killedEarly = true;
        clearTimeout(timer);
        proc.kill();
        const err = new Error(killOn);
        err.partialOutput = Buffer.concat(chunks).toString();
        reject(err);
      }
    });
    proc.stderr.on('data', d => { stderr += d.toString(); });
    proc.on('error', err => { clearTimeout(timer); reject(err); });
    proc.on('close', code => {
      clearTimeout(timer);
      if (killedEarly) return;
      if (code === 0) resolve(Buffer.concat(chunks));
      else {
        const stdout = Buffer.concat(chunks).toString();
        const raw = stripProxy(stderr) || stripProxy(stdout) || `${bin} exited with code ${code}`;
        // Falls back to the exit code, not the raw text, when the whole thing was Baileys noise —
        // reverting to raw here would defeat the point of stripping it in the first place.
        const err = new Error(stripBaileysNoise(raw) || `${bin} exited with code ${code}`);
        // Full, unfiltered output for mudslide-debug.log (see runMudslide's catch) — err.message
        // above is the cleaned version that reaches the operator email / dashboard usage log.
        err.partialOutput = stderr || stdout;
        reject(err);
      }
    });

    if (input !== undefined) {
      proc.stdin.write(input);
      proc.stdin.end();
    }
  });
}

async function getProxiedIpInfo(userDir, token, startedAt = Date.now(), signal) {
  const confPath = await proxyConfPath(userDir, token).catch(() => null);
  if (!confPath || !CONFIG.PROXYCHAINS_PATH) return null;

  await proxyRelayManager.acquireRelay(userDir, token);
  try {
    const stdout = await spawnWithTimeout(CONFIG.PROXYCHAINS_PATH, [
      '-f', confPath, 'curl', '-s', '--max-time', '10',
      'http://ip-api.com/json/?fields=query,city,country,countryCode'
    ], spawnBudget(startedAt), { signal }).catch(() => null);
    if (!stdout) return null;
    try {
      const { query: ip, city, country, countryCode } = JSON.parse(stdout.toString());
      return { ip, city, country, countryCode };
    } catch { return null; }
  } finally {
    await proxyRelayManager.releaseRelay(userDir);
  }
}

// Distinguishes "the proxy itself can't reach WhatsApp" from "something else is wrong" via a plain curl through the proxy chain (no mudslide/Baileys/Signal setup, so cheap enough to run right after any connectivity failure). Returns true (proxy fine), false (proxy is the problem), or null (no proxy configured — not applicable).
async function checkProxyReachable(userDir, token) {
  const confPath = await proxyConfPath(userDir, token).catch(() => null);
  if (!confPath || !CONFIG.PROXYCHAINS_PATH) return null;

  try {
    await proxyRelayManager.acquireRelay(userDir, token);
  } catch {
    return false;
  }
  const stdout = await spawnWithTimeout(CONFIG.PROXYCHAINS_PATH, [
    '-f', confPath, 'curl', '-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '8',
    'https://web.whatsapp.com'
  ], 12000).catch(() => '');
  await proxyRelayManager.releaseRelay(userDir).catch(() => {});
  return /^2/.test(stdout.toString().trim());
}

function isConnectivityFailure(message) {
  return typeof message === 'string' &&
    (message.includes(TIMED_OUT_LABEL) || message.includes(CONNECTION_CLOSED_MARKER));
}

// Only runs the relatively expensive (~8-12s) proxy check when the failure looks connectivity-related in the first place — a device-unlink or any other non-connectivity error wouldn't be explained by the proxy anyway. Returns the (possibly rewritten) message alongside the reason it determined, so the caller can pass both straight into classify() without re-detecting anything.
async function diagnoseConnectivityFailure(userDir, token, message) {
  if (!isConnectivityFailure(message)) return { message, reason: undefined };
  const proxyOk = await checkProxyReachable(userDir, token).catch(() => null);
  if (proxyOk === false) return { message: PROXY_UNREACHABLE_LABEL, reason: PROXY_UNREACHABLE };
  return { message, reason: message.includes(CONNECTION_CLOSED_MARKER) ? UNEXPECTED_CLOSURE : TIMED_OUT };
}

// Wraps a function that doesn't route through runMudslide (which diagnoses this internally) so its failures get the same treatment — assumes (userDir, token, ...) is the wrapped fn's own argument order.
function diagnoseConnectivityFailureWrapper(fn, action) {
  return async (userDir, token, ...rest) => {
    try {
      return await fn(userDir, token, ...rest);
    } catch (err) {
      const { message, reason } = await diagnoseConnectivityFailure(userDir, token, err.message);
      err.message = message;
      err = errorHandling.classify(err, { userDir, token, action, reason });
      throw err;
    }
  };
}

// label identifies this specific invocation for the debug log (e.g. 'to=+919...', 'me', 'groups')
// — action is the higher-level operation name (e.g. 'sendMessage') for the notification email's
// subject, so a busy account's per-recipient label doesn't leak into "Action:" there. Defaults to
// label for any caller that genuinely has nothing more specific to say.
async function runMudslide(args, timeoutMs, userDir, token, label = 'mudslide', action = label, signal, { queryTimeoutMs = MUDSLIDE_QUERY_TIMEOUT_MS } = {}) {
  const confPath = (userDir && token) ? await proxyConfPath(userDir, token) : null;
  const useProxy = confPath && CONFIG.PROXYCHAINS_PATH;
  const bin  = useProxy ? CONFIG.PROXYCHAINS_PATH : CONFIG.MUDSLIDE_PATH;
  const mudslideArgs = [
    '--connect-timeout', String(MUDSLIDE_CONNECT_TIMEOUT_MS),
    '--query-timeout', String(queryTimeoutMs),
    ...args
  ];
  const argv = useProxy ? ['-f', confPath, CONFIG.MUDSLIDE_PATH, ...mudslideArgs] : mudslideArgs;

  const spawnStartedAt = Date.now();
  if (userDir) await logCheckpoint(userDir, `${label}: starting mudslide (budget ${timeoutMs}ms)...`);
  try {
    // killOn: NOT_REGISTERED_MARKER cuts an unattended-pairing hang short the moment Baileys prints it, instead of waiting out the full timeoutMs budget.
    const stdout = await spawnWithTimeout(bin, argv, timeoutMs, { signal, killOn: NOT_REGISTERED_MARKER });
    const output = stripProxy(stdout.toString());
    if (userDir) await logCheckpoint(userDir, `${label}: mudslide done, took ${Date.now() - spawnStartedAt}ms`);
    if (userDir) await appendMudslideDebugLog(userDir, label, output);
    return output;
  } catch (err) {
    if (userDir) await logCheckpoint(userDir, `${label}: mudslide failed after ${Date.now() - spawnStartedAt}ms`);
    const combinedOutput = `${err.message || ''}\n${err.partialOutput || ''}`;
    let reason;
    // Baileys deciding the session needs re-pairing is the same condition as a confirmed unlink — collapse it into that reason and purge now so nothing queued behind this repeats the same hang.
    if (combinedOutput.includes(DEVICE_UNLINKED_MARKER) || combinedOutput.includes(NOT_REGISTERED_MARKER)) {
      reason = DEVICE_UNLINKED;
      if (userDir) await purgeMudslideCache(userDir, `device unlinked — marker seen during ${label}`).catch(() => {});
    } else if (combinedOutput.includes(RECIPIENT_NOT_ON_WHATSAPP_MARKER)) {
      reason = RECIPIENT_NOT_ON_WHATSAPP;
    }
    if (userDir) {
      if (!reason) {
        const diagnosed = await diagnoseConnectivityFailure(userDir, token, err.message);
        err.message = diagnosed.message;
        reason = diagnosed.reason;
      }
      const partial = err.partialOutput ? `\n${stripProxy(err.partialOutput)}` : '';
      await appendMudslideDebugLog(userDir, `${label} (FAILED)`, (err.message || '') + partial);
      err = errorHandling.classify(err, { userDir, token, action, reason });
    }
    throw err;
  }
}

// Kills and forgets any login process tracked for userDir — guards on identity so a stale timer/call from an older generation can never clobber a newer one for the same user.
function killLoginProc(userDir, entry) {
  if (loginProcs.get(userDir) !== entry) return;
  clearTimeout(entry.reapTimer);
  loginProcs.delete(userDir);
  if (!entry.proc.killed) entry.proc.kill();
}

// Kills every tracked login process, for graceful shutdown.
function killAllLoginProcs() {
  for (const [userDir, entry] of loginProcs) killLoginProc(userDir, entry);
}

// Not wrapped like the rest of this file's public calls — resolves as soon as the QR text is available, while the login process keeps running in the background until scanned, tracked via loginProcs/reapTimer instead of a timeout around the whole function.
async function getQRCode(userDir, token) {
  const existing = loginProcs.get(userDir);
  if (existing) killLoginProc(userDir, existing);

  await purgeMudslideCache(userDir, 'clearing stale state before a fresh QR login');

  const confPath = token ? await proxyConfPath(userDir, token) : null;
  const useProxy = confPath && CONFIG.PROXYCHAINS_PATH;
  const bin  = useProxy ? CONFIG.PROXYCHAINS_PATH : CONFIG.MUDSLIDE_PATH;
  const mudslideArgs = [
    '-c', mudslideDir(userDir),
    '--connect-timeout', String(MUDSLIDE_CONNECT_TIMEOUT_MS),
    '--query-timeout', String(MUDSLIDE_QUERY_TIMEOUT_MS),
    // The QR text is shown directly to the user in the dashboard, so silence mudslide's own pino output just for this invocation rather than touching the shared trace-level default.
    '--log-level', 'silent',
    'login'
  ];
  const argv = useProxy
    ? ['-f', confPath, CONFIG.MUDSLIDE_PATH, ...mudslideArgs]
    : mudslideArgs;

  if (useProxy) await proxyRelayManager.acquireRelay(userDir, token);
  let relayReleased = !useProxy;
  const releaseRelayOnce = () => {
    if (relayReleased) return;
    relayReleased = true;
    proxyRelayManager.releaseRelay(userDir).catch(() => {});
  };

  return new Promise((resolve, reject) => {
    const proc = spawn(bin, argv);
    const entry = { proc, reapTimer: null };
    loginProcs.set(userDir, entry);
    // Backstop for an unscanned QR — a real scan makes mudslide exit within seconds (see the "press any key" handling below) well before this fires.
    entry.reapTimer = setTimeout(() => killLoginProc(userDir, entry), LOGIN_REAP_MS);

    let output = '';
    let idleTimer = null;
    let resolved = false;
    let keypressSent = false;

    const onStdout = (data) => {
      output += data.toString();
      if (idleTimer) clearTimeout(idleTimer);
      const meaningful = output.split('\n')
        .filter(l => !l.trim().startsWith('Created mudslide cache folder'))
        .filter(l => !l.trim().startsWith('[proxychains]'))
        .join('\n').trim();
      if (meaningful && !resolved) {
        idleTimer = setTimeout(() => {
          resolved = true;
          resolve({ success: true, qr: stripProxy(output) });
        }, 2000);
      }
    };

    const onStderr = (data) => {
      const text = data.toString();
      // mudslide prints "press any key to exit" on stderr after a scan; stdin is a pipe (not a TTY), so send the keypress automatically.
      if (text.includes('press any key') && !keypressSent) {
        keypressSent = true;
        proc.stdin.write('\n');
      }
    };

    proc.stdout.on('data', onStdout);
    proc.stderr.on('data', onStderr);

    proc.on('close', () => {
      if (loginProcs.get(userDir) === entry) {
        clearTimeout(entry.reapTimer);
        loginProcs.delete(userDir);
      }
      releaseRelayOnce();
      if (idleTimer) clearTimeout(idleTimer);
      if (!resolved) {
        if (output.trim()) resolve({ success: true, qr: stripProxy(output) });
        else reject(new Error('No output from mudslide login'));
      }
    });

    setTimeout(() => {
      if (idleTimer) clearTimeout(idleTimer);
      if (!resolved) {
        if (output.trim()) resolve({ success: true, qr: stripProxy(output) });
        else { proc.kill(); reject(new Error('QR code timeout')); }
      }
    }, 30000);
  });
}

// Cheap, local-only check for whether a usable session exists — also finalizes a just-scanned session (creds.json is written in plaintext the moment a scan succeeds, before encryption), which is what actually completes a login, not getQRCode itself. No network call here; that's getWhatsappProxyIp's job, kept separate so this stays cheap enough to gate every mudslide-touching request.
async function isWhatsappConnected(userDir, token) {
  const encExists = await isLoggedIn(userDir);

  // creds.json only exists after a successful scan — check it specifically to avoid a false positive from the .mudslide dir merely being created at login-start.
  let plaintextReady = false;
  try {
    await fs.access(path.join(mudslideDir(userDir), 'creds.json'));
    plaintextReady = true;
  } catch {}

  if (plaintextReady && token) {
    // Only remove the plaintext dir once it's actually encrypted — deleting it unconditionally (the old behavior) destroyed a just-scanned session for good on any transient encrypt failure, with no way to retry.
    await encryptMudslideCache(userDir, token);
    await fs.rm(mudslideDir(userDir), { recursive: true, force: true });
  }

  return { loggedIn: plaintextReady || encExists };
}

// Real network round trip (acquires a relay) — deliberately not gated behind isWhatsappConnected, since this can legitimately be called before the device is confirmed connected.
async function getWhatsappProxyIp(userDir, token, signal) {
  const startedAt = Date.now();
  if (!(await isLoggedIn(userDir))) return { proxyIp: null };
  // Unlike everything else in this file, this is plain curl through the proxy — no Baileys connection, no local session state to desync — so it's safe to actually kill mid-flight, not just while queued.
  const proxyIp = await getProxiedIpInfo(userDir, token, startedAt, signal).catch(() => null);
  return { proxyIp };
}

// ---------- message de-duplication ----------
// Guards against a buggy caller re-sending the same message to the same
// recipient on repeat, which risks WhatsApp flagging the number as spam.
// One small encrypted file per user — bounded by distinct-recipient count,
// not total message count, so it stays cheap even for a heavy sender (unlike
// scanning usage.log, which has no per-recipient index and can reach 1MB+).

function lastMessagesPath(userDir) {
  return path.join(CONFIG.USERS_DIR, userDir, 'last-messages.enc');
}

// Digits-only for phone recipients (so "+91 98765 43210" / "919876543210" collide
// on the same key); group JIDs (...@g.us) are left as-is — stripping digits would
// collapse distinct groups onto the same key.
function normalizeRecipientKey(to) {
  return to.endsWith('@g.us') ? to : to.replace(/\D/g, '');
}

// Per-user promise chain — same shape as this file's own userQueue — so two
// sendMessage calls to *different* recipients for the same user can't lose an
// update to each other via an interleaved read-modify-write on the one shared
// store file. Deliberately separate from withSession's queue: this check runs
// *before* withSession is even entered (see sendMessage below), to avoid
// burning a queue slot/relay/decrypt-encrypt cycle on a message that's about
// to be discarded — the accepted tradeoff is a small race window for two
// genuinely simultaneous sends to the same recipient, not something this
// guards against.
const dedupWriteQueues = {};
function withDedupLock(userDir, fn) {
  const prev = dedupWriteQueues[userDir] || Promise.resolve();
  const run = prev.then(fn, fn);
  dedupWriteQueues[userDir] = run.then(() => {}, () => {});
  return run;
}

async function readLastMessages(userDir, token) {
  try {
    const raw = await fs.readFile(lastMessagesPath(userDir), 'utf8');
    return JSON.parse(decryptData(raw, token));
  } catch {
    return {}; // no file yet, or corrupt/undecryptable — fail open to "no known last message"
  }
}

// Never throws — a broken store must never block a real send.
async function isDuplicateSend(userDir, token, to, message) {
  return withDedupLock(userDir, async () => {
    const store = await readLastMessages(userDir, token);
    const entry = store[normalizeRecipientKey(to)];
    return entry ? isDuplicateMessage(entry.message, message) : false;
  }).catch(() => false);
}

// Called only after an actually-successful send — see sendMessage below.
async function recordSentMessage(userDir, token, to, message) {
  return withDedupLock(userDir, async () => {
    const store = await readLastMessages(userDir, token);
    store[normalizeRecipientKey(to)] = { message, timestamp: new Date().toISOString() };
    await fs.writeFile(lastMessagesPath(userDir), encryptData(JSON.stringify(store), token));
  }).catch(() => {});
}

async function purgeLastMessages(userDir) {
  await fs.rm(lastMessagesPath(userDir), { force: true }).catch(() => {});
}

async function sendMessage(userDir, token, to, message, signal, skipDedup = false) {
  if (!skipDedup && await isDuplicateSend(userDir, token, to, message)) {
    // Visible in the user's own activity logs (so they can see a send was
    // blocked) but explicitly excluded from the stats bump — a skipped send
    // never actually reached WhatsApp, so it shouldn't count as an attempt.
    await usageService.appendUsageLog(
      userDir, 'sendMessage', false,
      'Skipped — duplicate of the last message sent to this recipient',
      { to, message, skipped: true, reason: 'duplicate_message' },
      token, { countTowardStats: false }
    );
    return { skipped: true, reason: 'duplicate_message' };
  }
  // signal only gates withSession's early-bail while queued — never forwarded to the actual send, since WhatsApp's servers may already have it while our own local session update (persisted only after a normal finish) hasn't, and killing mid-flight would desync the two.
  const result = await withSession(userDir, token, async (credPath, timeoutMs) => {
    return runMudslide(['-c', credPath, 'send', to, message, '--live-check'], timeoutMs, userDir, token, `to=${to}`, 'sendMessage');
  }, 'sendMessage', { to, message }, true, signal);
  await recordSentMessage(userDir, token, to, message); // only reached on success — withSession throws on failure
  return result;
}

// Keeps only what's useful for diagnosing a "reports success but doesn't decrypt on the recipient's device" case out of mudslide's otherwise very noisy trace-level output (1.5MB+ from a single send if kept raw): warnings/errors, session/prekey/retry-receipt activity, connection-lifecycle events, and mudslide's own non-pino signale lines (which never carry a "level" field).
const RELEVANT_LOG_RE = /retry|resend|prekey|session|decrypt|encrypt|unavailable|not-authorized|errored|handshake|<failure|already closed|Connection Failure|usync|device/i;
function filterRelevantMudslideOutput(output) {
  return output.split('\n').filter(line => {
    if (!line.trim()) return false;
    const levelMatch = line.match(PINO_LEVEL_RE);
    if (!levelMatch) return true;
    if (Number(levelMatch[1]) >= 40) return true;
    return RELEVANT_LOG_RE.test(line);
  }).join('\n');
}

async function appendMudslideDebugLog(userDir, label, output) {
  const entry = `\n--- ${new Date().toISOString()} ${label} ---\n${filterRelevantMudslideOutput(output)}\n`;
  await fs.appendFile(path.join(CONFIG.USERS_DIR, userDir, 'mudslide-debug.log'), entry).catch(() => {});
}

async function sendMedia(userDir, token, to, mediaPath, caption = '', signal) {
  // Same reasoning as sendMessage above — signal only gates the queued case.
  return withSession(userDir, token, async (credPath, timeoutMs) => {
    const ext = mediaPath.split('.').pop().toLowerCase();
    const isImage = ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext);
    const cmd = isImage ? 'send-image' : 'send-file';
    const args = ['-c', credPath, cmd, to, mediaPath, '--live-check'];
    if (caption) args.push('--caption', caption);
    await runMudslide(args, timeoutMs, userDir, token, `to=${to}`, 'sendMedia');
  }, 'sendMedia', { to, ...(caption && { caption }) }, true, signal);
}

async function getGroups(userDir, token, signal) {
  // signal only gates withSession's early-bail while queued — not forwarded to runMudslide/spawn, same reasoning as confirmWhatsappIsActuallyConnected above.
  return withSession(userDir, token, async (credPath, timeoutMs) => {
    const output = await runMudslide(['-c', credPath, 'groups'], timeoutMs, userDir, token, 'groups', 'getGroups', undefined, { queryTimeoutMs: MUDSLIDE_GROUPS_QUERY_TIMEOUT_MS });

    try {
      const parsed = JSON.parse(output);
      if (Array.isArray(parsed)) {
        return parsed.map(g => ({ name: g.subject || g.name || g.id, id: g.id })).filter(g => g.id);
      }
    } catch {}

    return output.split('\n').filter(Boolean).map(line => {
      try {
        const g = JSON.parse(line);
        if (g && g.id) return { name: g.subject || g.name || g.id, id: g.id };
      } catch {}
      const match = line.match(/^(.*?)\s*\(([^)]+@g\.us)\)\s*$/);
      if (match) return { name: match[1].trim(), id: match[2].trim() };
      return null;
    }).filter(Boolean);
  }, 'getGroups', {}, true, signal);
}

function parseJsonLines(output) {
  try {
    const parsed = JSON.parse(output);
    if (Array.isArray(parsed)) return parsed;
  } catch {}

  return output.split('\n').filter(Boolean).map(line => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
}

// mudslide's stdout also carries Baileys' own pino logging at whatever
// globalOptions.logLevel is configured to (trace here, see whatsapp.ts) —
// every one of those lines is valid JSON too, so parseJsonLines(output)[0]
// isn't reliably our actual result. Each getter below picks out the one
// line shaped like its real command output instead of trusting position.
async function getCommunities(userDir, token, adminOnly, signal) {
  return withSession(userDir, token, async (credPath, timeoutMs) => {
    const args = ['-c', credPath, 'communities'];
    if (adminOnly) args.push('--admin-only');
    const output = await runMudslide(args, timeoutMs, userDir, token, 'communities');
    return parseJsonLines(output)
      .filter(line => line && typeof line.id === 'string' && typeof line.subject === 'string')
      .map(c => ({ name: c.subject || c.name || c.id, id: c.id }));
  }, 'getCommunities', { adminOnly: !!adminOnly }, true, signal);
}

async function getCommunityInfo(userDir, token, communityId, signal) {
  return withSession(userDir, token, async (credPath, timeoutMs) => {
    const output = await runMudslide(['-c', credPath, 'community-info', communityId], timeoutMs, userDir, token, 'community-info');
    const info = parseJsonLines(output).find(line => line && Array.isArray(line.participants));
    if (!info) throw new Error('Could not read community info');
    return info;
  }, 'getCommunityInfo', { communityId }, true, signal);
}

// Deletes all session files — after the user confirms device removal from
// WhatsApp, on a confirmed unlink detected elsewhere, or to clear stale state
// before a fresh QR login. `reason` is logged so a since-vanished .mudslide.enc
// is traceable after the fact instead of leaving no record of why or when.
async function purgeMudslideCache(userDir, reason = 'unspecified') {
  await logCheckpoint(userDir, `purging local session (${reason})`);
  await fs.rm(mudslideDir(userDir), { recursive: true, force: true });
  await fs.rm(mudslideEncFile(userDir), { force: true });
  await fs.rm(`/tmp/watobot-proxy-${userDir}.conf`, { force: true });
  await purgeLastMessages(userDir);
}

module.exports = {
  getQRCode: diagnoseConnectivityFailureWrapper(getQRCode, 'getQRCode'),
  isWhatsappConnected,
  // diagnoseConnectivityFailureWrapper can't apply to confirmWhatsappIsActuallyConnected — its return shape differs by error, so simply rethrowing won't do.
  confirmWhatsappIsActuallyConnected: withErrorOnTimeout(confirmWhatsappIsActuallyConnected, OPERATION_TIMEOUT_MS, `confirmWhatsappIsActuallyConnected timed out after ${OPERATION_TIMEOUT_MS}ms`),
  getWhatsappProxyIp: diagnoseConnectivityFailureWrapper(withErrorOnTimeout(getWhatsappProxyIp, OPERATION_TIMEOUT_MS, `getWhatsappProxyIp timed out after ${OPERATION_TIMEOUT_MS}ms`), 'getWhatsappProxyIp'),
  sendMessage,
  sendMedia,
  getGroups,
  getCommunities,
  getCommunityInfo,
  purgeMudslideCache,
  killAllLoginProcs
};

// Test-only scaffolding — never imported by real application code, only by
// test/mudslideService.*.test.js, to exercise these internal mechanics
// (marker detection, kill timing, queue backstop) directly rather than only
// through the public API above.
module.exports.__test = { runMudslide, withSession, diagnoseConnectivityFailure };
