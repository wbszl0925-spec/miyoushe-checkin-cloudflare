// QQ Open Platform HTTP callback. Keep QQ_BOT (AppID:AppSecret) and any QQ_APP_ID override
// in the Worker runtime, never in the repository, dashboard HTML, or KV.
import { loadLastRun, type RunSummary } from "./store";

const api = "https://api.bot.qq.com";
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2,"0")).join("");
const reply = (data: object, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
const fail = (message: string, code = 400) => reply({ ok: false, message }, code);
function settings(env: Env) {
  const value = (env as Env & { QQ_BOT?: string }).QQ_BOT?.trim();
  const parts = value?.match(/^(\d{5,20})\s*[:：]\s*([^\s:：]{12,160})$/);
  if (!parts) return null;
  // Allow an administrator to correct just the public ID without re-entering the secret.
  const appId = (env as Env & { QQ_APP_ID?: string }).QQ_APP_ID?.trim() || parts[1]!;
  if (!/^\d{5,20}$/.test(appId)) return null;
  return { appId, clientSecret: parts[2]!, prefix: "qq:" + appId + ":" };
}
type Bot = NonNullable<ReturnType<typeof settings>>;

async function call(path: string, body: object, headers: Record<string,string> = {}) {
  const r = await fetch(api + path, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(8000),
    headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  const data = await r.json<Record<string,unknown>>().catch(() => ({} as Record<string,unknown>));
  const rawCode = data.code ?? data.err_code;
  if (!r.ok || (rawCode != null && Number(rawCode) !== 0)) {
    const code = Number(rawCode);
    throw new QqError("QQ 接口 HTTP " + r.status + (Number.isInteger(code) ? "，错误码 " + code : ""));
  }
  return data;
}
class QqError extends Error {}
function explain(e: unknown) { return e instanceof QqError ? e.message : "QQ 接口暂时不可用，请稍后再试"; }
let cache: { bot: Bot; until: number; token: string } | undefined;
async function token(bot: Bot) {
  if (cache && cache.bot.appId === bot.appId && cache.bot.clientSecret === bot.clientSecret && Date.now() < cache.until) return cache.token;
  const data = await call("/app/getAppAccessToken", { appId: bot.appId, clientSecret: bot.clientSecret });
  if (typeof data.access_token !== "string" || !data.access_token) throw new QqError("QQ 鉴权失败，请核对 QQ_BOT");
  cache = { bot, token: data.access_token, until: Date.now() + Math.max(0, Number(data.expires_in) - 180) * 1000 };
  return cache.token;
}
async function deliver(env: Env, bot: Bot, to: string, content: string, mode: "daily"|"reply"|"test", msgId?: string) {
  let error = "";
  try {
    const data = await call("/v2/users/" + encodeURIComponent(to) + "/messages",
      { msg_type: 0, content, ...(msgId ? { msg_id: msgId, msg_seq: 1 } : {}) },
      { Authorization: "QQBot " + await token(bot), "X-Union-Appid": bot.appId });
    if (!data.id && !data.msg_id && data.code !== 0) throw new QqError("未收到 QQ 的发送确认");
  } catch (e) { cache = undefined; error = explain(e); }
  const record = { at: new Date().toISOString(), mode, error };
  await env.MIYO_KV.put(bot.prefix + (mode === "reply" ? "reply" : "push"), JSON.stringify(record)).catch(() => {});
  return error;
}

export function report(run: RunSummary | null) {
  if (!run) return "目前还没有米游社签到记录。";
  const date = new Date(Date.parse(run.at) + 8 * 3600000).toISOString().slice(0,16).replace("T"," ");
  const rows = new Map<string, Map<string,number>>();
  let ok = 0, expired = false;
  for (const r of run.results) {
    const name = r.game || "其他";
    const counts = rows.get(name) || new Map<string,number>();
    const label = r.status === "already" ? "已签" : r.status === "success" ? "成功" : r.status === "cookie_expired" ? "登录失效" : r.status === "skipped" ? "跳过" : "失败";
    if (r.status === "success" || r.status === "already") ok++;
    if (r.status === "cookie_expired") expired = true;
    counts.set(label, (counts.get(label) || 0) + 1);
    rows.set(name, counts);
  }
  const lines = Array.from(rows, ([name, counts]) => name + "  " + Array.from(counts, ([k,v]) => k + " " + v).join("，"));
  const done = run.results.length > 0 && ok === run.results.length;
  return ["米游社签到" + (done ? "完成" : "有异常"), date + " 北京时间 · " + (run.triggered_by === "cron" ? "自动" : "手动"),
    ...lines, "已完成 " + ok + "/" + run.results.length,
    ...(expired ? ["请到用户管理中重新扫码授权。"] : done ? [] : ["请查看签到记录，核对未完成的项目。"])].join("\n");
}

// Called only after the check-in attempt. QQ outages never change the check-in result.
export async function dailyQq(env: Env, run?: RunSummary) {
  try {
    const bot = settings(env);
    if (!bot) return;
    const owner = await env.MIYO_KV.get(bot.prefix + "owner");
    if (!owner) return;
    await deliver(env, bot, owner, run ? report(run) : "米游社自动签到执行异常，未能生成完整报告。请到签到后台核对。", "daily");
  } catch { console.warn("QQ daily report unavailable"); }
}

// Call only from the authenticated admin router.
export async function qqAdmin(env: Env, req: Request, path: string) {
  const bot = settings(env), kv = env.MIYO_KV;
  if (path === "/api/qq/status" && req.method === "GET") {
    if (!bot) return reply({ configured: false, bound: false });
    const [owner, push, response] = await Promise.all([kv.get(bot.prefix+"owner"), kv.get(bot.prefix+"push","json"), kv.get(bot.prefix+"reply","json")]);
    return reply({ configured: true, bound: !!owner, push, response });
  }
  if (req.method !== "POST" || req.headers.get("Origin") !== new URL(req.url).origin || req.headers.get("X-Checkin-UI") !== "qq") return fail("请从推送管理页操作",403);
  if (!bot) return fail("请先设置 Cloudflare 加密变量 QQ_BOT");
  const owner = await kv.get(bot.prefix+"owner");
  if (path === "/api/qq/connect") {
    try { return await gateway(env,bot,owner); } catch (e) { return fail(explain(e),502); }
  }
  if (path === "/api/qq/pair") {
    if (owner) return fail("已绑定，不能覆盖现有接收人");
    try { await token(bot); } catch (e) {
      // Authenticated dashboard only. Never include raw API responses or the bot secret.
      return fail("QQ 鉴权未通过（AppID " + bot.appId + "）。" + explain(e), 502);
    }
    const code = hex(crypto.getRandomValues(new Uint8Array(8)).buffer);
    await kv.put(bot.prefix+"pair",JSON.stringify({ code, until: Date.now()+300000 }),{expirationTtl:300});
    return reply({ code });
  }
  if (path === "/api/qq/test" && owner) {
    const error = await deliver(env,bot,owner,"米游社签到通知测试\n" + report(await loadLastRun(env)),"test");
    return error ? fail(error,502) : reply({ ok:true });
  }
  if (path === "/api/qq/unlink") {
    await kv.delete(bot.prefix+"pair");
    await kv.delete(bot.prefix+"owner");
    return reply({ ok:true });
  }
  return fail("请先完成本人私聊绑定");
}

async function handleMessage(env: Env, bot: Bot, d: any, session?: {code:string; owner:string|null}) {
  const to = d?.author?.user_openid || d?.author?.id;
  if (typeof to !== "string" || !/^[A-Za-z0-9_-]{4,128}$/.test(to) || !d.id || typeof d.id !== "string") return;
  const text = String(d.content || "").trim().replace(/^\//,"");
  const kv = env.MIYO_KV;
  const owner = await kv.get(bot.prefix+"owner");
  if (session && (session.owner !== owner || (!owner && !session.code))) return;
  if (owner && owner !== to) return;
  const bind = text.match(/^绑定\s*([a-f0-9]{16})$/i);
  if (!owner && !bind) return;
  if (!bind && !["查询","签到查询","签到结果","帮助"].includes(text)) return;
  const eventKey = bot.prefix+"seen:"+hex(await crypto.subtle.digest("SHA-256",enc.encode(d.id)));
  if (await kv.get(eventKey)) return;
  if (!owner && bind) {
    const pending = session ? { code:session.code, until:Infinity } : await kv.get<{code:string;until:number}>(bot.prefix+"pair","json");
    if (!pending || pending.until <= Date.now() || pending.code !== bind[1]!.toLowerCase()) return;
    await kv.put(bot.prefix+"owner",to);
    await kv.delete(bot.prefix+"pair");
  } else if (bind) return;
  await kv.put(eventKey,"1",{expirationTtl:600});
  const content = bind && session ? "已绑定本人私聊。每日签到由云端自动执行，推送以 QQ 许可为准。" : bind ? "已绑定本人私聊。发送「查询」可查看最近一次签到结果。" :
    text === "帮助" ? "发送「查询」查看最近一次签到结果。每日签到由云端自动执行。" : report(await loadLastRun(env));
  const replyError = await deliver(env,bot,to,content,"reply",d.id);
  return { bound:!!bind, replyError };
}

// QQ webhook handshake and event verification, using standard Web Crypto Ed25519.
async function signer(secret: string) {
  const seed = enc.encode(secret.repeat(Math.ceil(32 / secret.length))).slice(0,32);
  const der = Uint8Array.of(48,46,2,1,0,48,5,6,3,43,101,112,4,34,4,32,...seed);
  return crypto.subtle.importKey("pkcs8",der,"Ed25519",true,["sign"]);
}
function recent(ts: string) { return /^\d{10}$/.test(ts) && Math.abs(Date.now()/1000 - Number(ts)) <= 300; }
export async function qqHook(env: Env, req: Request, ctx: ExecutionContext) {
  const bot = settings(env);
  if (!bot || req.method !== "POST") return fail("Not found",404);
  const app = req.headers.get("X-Bot-Appid");
  if (app && app !== bot.appId) return fail("Forbidden",403);
  if (Number(req.headers.get("Content-Length")) > 131072) return fail("Too large",413);
  const raw = await req.text();
  if (raw.length > 131072) return fail("Too large",413);
  let event;
  try { event = JSON.parse(raw); } catch { return fail("Bad request"); }
  if (event?.op === 13) {
    const plain = event.d?.plain_token, ts = String(event.d?.event_ts);
    if (!recent(ts) || typeof plain !== "string" || !/^[a-zA-Z0-9_+=\/-]{8,128}$/.test(plain)) return fail("Bad challenge");
    const sig = await crypto.subtle.sign("Ed25519",await signer(bot.clientSecret),enc.encode(ts + plain));
    return reply({ plain_token:plain, signature:hex(sig) });
  }
  const ts = req.headers.get("X-Signature-Timestamp") || "";
  const signature = req.headers.get("X-Signature-Ed25519") || "";
  if (!recent(ts) || !/^[a-fA-F0-9]{128}$/.test(signature)) return fail("Forbidden",403);
  const { x } = await crypto.subtle.exportKey("jwk",await signer(bot.clientSecret));
  const pub = await crypto.subtle.importKey("jwk",{ kty:"OKP",crv:"Ed25519",x },"Ed25519",false,["verify"]);
  const bytes = Uint8Array.from(signature.match(/../g)!, s=>parseInt(s,16));
  if (!await crypto.subtle.verify("Ed25519",pub,bytes,enc.encode(ts+raw))) return fail("Forbidden",403);
  if (event?.op === 0 && event.t === "C2C_MESSAGE_CREATE") {
    ctx.waitUntil(handleMessage(env,bot,event.d).catch(() => console.warn("QQ private message processing failed")));
  }
  return reply({ op:12, d:0 });
}

// This short-lived connection is scoped to a logged-in dashboard request.
// Pairing codes live only in this request. No access token goes to the browser.
async function gateway(env: Env, bot: Bot, owner: string | null) {
  const auth = "QQBot " + await token(bot);
  const r = await fetch(api + "/gateway", {
    headers: { Authorization: auth, "X-Union-Appid": bot.appId },
    redirect: "manual", signal: AbortSignal.timeout(10000)
  });
  const info = await r.json<{url?:string,code?:number}>().catch(() => null);
  if (!r.ok || !info?.url) throw new QqError("QQ 网关请求失败，HTTP " + r.status +
    (typeof info?.code === "number" ? "，错误码 " + info.code : ""));
  const dest = new URL(info.url);
  if (dest.protocol !== "wss:" || !["api.sgroup.qq.com","api.bot.qq.com"].includes(dest.hostname)
    || dest.port || dest.username || dest.password) throw new QqError("无法确认 QQ 网关地址");
  dest.protocol = "https:";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(),12000);
  const upgrade = await fetch(dest.href, { headers: { Upgrade: "websocket" },
    redirect: "manual", signal: controller.signal }).finally(() => clearTimeout(timeout));
  const ws = upgrade.webSocket;
  if (!ws) throw new QqError("QQ 连接未建立，HTTP " + upgrade.status);
  const code = owner ? "" : hex(crypto.getRandomValues(new Uint8Array(8)).buffer);
  let cancel = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      let done = false, ready = false, busy = false, hello = false, seq: number|null = null;
      let beat: ReturnType<typeof setInterval> | undefined;
      let end = setTimeout(() => finish("QQ 登录超时，请重试"), 15000);
      const emit = (data: object) => c.enqueue(enc.encode(JSON.stringify(data)+"\n"));
      function finish(error = "", cancelled = false) {
        if (done) return;
        done = true;
        clearTimeout(end);
        clearInterval(beat);
        try { ws!.close(1000,"done"); } catch {}
        if (!cancelled) {
          if (error) emit({error});
          c.close();
        }
      }
      cancel = () => finish("",true);
      ws.addEventListener("close", e => finish("QQ 连接关闭，状态码 " + e.code));
      ws.addEventListener("error", () => finish("QQ 连接中断，请重新连接"));
      ws.addEventListener("message", async e => {
        if (done || typeof e.data !== "string" || e.data.length > 131072) return;
        try {
          const p = JSON.parse(e.data);
          if (typeof p.s === "number") seq = p.s;
          if (p.op === 10 && !hello) {
            hello = true;
            ws.send(JSON.stringify({op:2,d:{token:auth,intents:1<<25,shard:[0,1],
              properties:{$os:"linux",$browser:"checkin",$device:"checkin"}}}));
            const interval = Math.min(40000,Math.max(5000, Number(p.d?.heartbeat_interval)||30000));
            beat = setInterval(() => {
              if (done) return;
              try { ws.send(JSON.stringify({op:1,d:seq})); emit({ping:true}); }
              catch { finish("QQ 连接中断，请重试"); }
            }, interval);
          } else if (p.op === 7 || p.op === 9) {
            finish("QQ 未接受当前连接，请检查机器人接入方式和单聊权限");
          } else if (p.op === 0 && p.t === "READY" && hello && !ready) {
            ready = true;
            clearTimeout(end);
            end = setTimeout(() => finish("本次连接已结束，需要时请重新连接"),300000);
            emit({ready:true,code});
          } else if (p.op === 0 && p.t === "C2C_MESSAGE_CREATE" && ready && !busy) {
            const from = p.d?.author?.user_openid || p.d?.author?.id;
            const msg = String(p.d?.content || "").trim().replace(/^\//,"");
            if (owner ? from !== owner : msg.match(/^绑定\s*([a-f0-9]{16})$/i)?.[1]?.toLowerCase() !== code) return;
            busy = true;
            try {
              const result = await handleMessage(env,bot,p.d,{code,owner});
              if (done || !result) return;
              emit(result);
              if (result.bound) finish();
            } finally { busy = false; }
          }
        } catch { finish("未能处理 QQ 消息，请刷新绑定状态"); }
      });
      ws.accept();
      emit({connecting:true});
    },
    cancel() { cancel(); }
  });
  return new Response(stream,{headers:{"Content-Type":"application/x-ndjson; charset=utf-8",
    "Cache-Control":"no-store, no-transform","X-Content-Type-Options":"nosniff"}});
}
