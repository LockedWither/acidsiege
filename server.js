/* ============================================================
   ACID SIEGE — authoritative multiplayer server
   - serves the static client files
   - matchmakes 2 players into a room
   - runs ONE simulation per room, streams state to both clients
   Run:  npm install && npm start   then open http://localhost:8080
   ============================================================ */
const http = require("http");
const fs   = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { Game, PALETTE, ARSENAL, COLS, ROWS } = require("./engine");

const PORT = process.env.PORT || 8080;
const TICK_MS = 33;   // sim + broadcast rate (~30Hz)

// ---- usage stats (in-memory; resets on restart/redeploy) ----
const stats = { pageViews:0, singleplayer:0, multiplayer:0, connections:0, matches:0, online:0, peakOnline:0, since:new Date().toISOString() };

// ---- per-IP rate limiting (in-memory; resets on restart/redeploy) ----
const RATE_WIN = 60*1000;
const RATE_MAX = { http:120, save:20, score:30 };   // requests per minute
const buckets = new Map();                           // ip -> {n,t}
function allow(ip, kind){
  const now=Date.now(); let b=buckets.get(ip);
  if(!b || now-b.t > RATE_WIN){ b={n:0,t:now}; buckets.set(ip,b); }
  if(++b.n > RATE_MAX[kind]) return false;
  if(buckets.size>10000){ for(const [k,v] of buckets) if(now-v.t>RATE_WIN) buckets.delete(k); }  // the limiter must not be a memory leak itself
  return true;
}
function ipOf(req){ return (req.headers["x-forwarded-for"]||"").split(",")[0].trim() || req.socket.remoteAddress || "?"; }

// ---- single-player saves: { clientId -> lastGameState } (file-backed; survives restarts, not redeploys) ----
// Hardened: ids are validated against the client's format, the store is a null-prototype object
// (no __proto__ games), entries are capped, and writes are rate-limited (see /save below).
const SAVE_FILE   = path.join(__dirname, "saves.json");
const SAVE_ID_RE   = /^p[a-z0-9]{10,30}$/;
const MAX_SAVES    = 20000;
const MAX_SAVE_BODY = 40000;                         // real saves are tiny — 40KB is generous
let saves = Object.create(null);
try { const j=JSON.parse(fs.readFileSync(SAVE_FILE,"utf8")); if(j && typeof j==="object") saves=Object.assign(Object.create(null), j); } catch {}
let saveTimer = null;
function persistSaves(){ if(saveTimer) return; saveTimer = setTimeout(()=>{ saveTimer=null; fs.writeFile(SAVE_FILE, JSON.stringify(saves), ()=>{}); }, 800); }

// ---- leaderboards: per-name bests, separate single-player & multiplayer (file-backed) ----
const LB_FILE = path.join(__dirname, "leaderboard.json");
let lb = { sp:{}, mp:{} }; try { const j=JSON.parse(fs.readFileSync(LB_FILE,"utf8")); if(j&&j.sp&&j.mp) lb=j; } catch {}
let lbTimer = null;
function persistLB(){ if(lbTimer) return; lbTimer = setTimeout(()=>{ lbTimer=null; fs.writeFile(LB_FILE, JSON.stringify(lb), ()=>{}); }, 800); }
function lbSubmit(scope,name,d){
  if(scope!=="sp"&&scope!=="mp") return;
  const nm=String(name||"guest").slice(0,16).replace(/[^\x20-\x7E]/g,"").trim()||"guest";   // printable chars only
  const e=lb[scope][nm]||(lb[scope][nm]={money:0,weapons:0,levels:0,wave:0,wins:0});
  e.money=Math.max(e.money, Math.min(Math.floor(+d.money||0), 1e12));                      // sanity clamps — a leaderboard entry must not be a data dump
  e.weapons=Math.max(e.weapons, Math.min(d.weapons|0, 1e4));
  e.levels=Math.max(e.levels, Math.min(d.levels|0, 1e4));
  e.wave=Math.max(e.wave,   Math.min(d.wave|0,   1e5));
  e.wins+=Math.min(d.winInc|0, 1); persistLB();
}
function lbTop(scope,cat){ const s={};                     // scope "all" merges solo + PvP bests into one global board
  const scopes=scope==="mp"?["mp"]:scope==="all"?["sp","mp"]:["sp"];
  scopes.forEach(sc=>{ Object.entries(lb[sc]||{}).forEach(([n,e])=>{
    const m=s[n]||(s[n]={money:0,weapons:0,levels:0,wave:0,wins:0});
    m.money=Math.max(m.money,e.money|0); m.weapons=Math.max(m.weapons,e.weapons|0);
    m.levels=Math.max(m.levels,e.levels|0); m.wave=Math.max(m.wave,e.wave|0); m.wins+=e.wins|0;
  }); });
  return Object.keys(s).map(n=>({name:n,value:s[n][cat]||0,wave:s[n].wave,money:s[n].money,levels:s[n].levels,wins:s[n].wins}))
    .filter(e=>e.value>0).sort((a,b)=>b.value-a.value).slice(0,50); }

// ---- static file server ----
const MIME = { ".html":"text/html; charset=utf-8", ".js":"text/javascript", ".css":"text/css", ".json":"application/json",
               ".png":"image/png", ".svg":"image/svg+xml", ".ico":"image/x-icon", ".webmanifest":"application/manifest+json" };
const ROUTES = {                              // clean URLs → files
  "/":            "/index.html",
  "/singleplayer":"/modes/singleplayer.html",
  "/play":        "/modes/singleplayer.html",
  "/multiplayer": "/modes/multiplayer.html",
  "/online":      "/modes/multiplayer.html",
  "/admin":       "/admin.html",
  "/world":       "/modes/world.html",
  "/conquer":     "/modes/world.html",
};
// Static allowlist: the file server must serve ONLY the client the site needs.
// Everything else in the repo (server files, .git, .test, stray copies) is 404.
const STATIC_OK = new Set([
  "/index.html", "/core.js", "/worldmap.js", "/admin.html",
  "/modes/singleplayer.html", "/modes/multiplayer.html", "/modes/world.html",
]);
const server = http.createServer((req,res)=>{
  let url = req.url.split("?")[0];
  if(url==="/healthz"){ res.writeHead(200,{"Content-Type":"text/plain"}); return res.end("ok"); }
  if(url==="/robots.txt"){ res.writeHead(200,{"Content-Type":"text/plain"}); return res.end("User-agent: *\nAllow: /\n"); }
  if(url==="/stats"){ res.writeHead(200,{"Content-Type":"application/json"}); return res.end(JSON.stringify(stats,null,2)); }
  if(url==="/load"){ const id=new URL(req.url,"http://x").searchParams.get("id");
    res.writeHead(200,{"Content-Type":"application/json"});
    return res.end(SAVE_ID_RE.test(String(id||"")) ? JSON.stringify(saves[id]||null) : "null"); }
  if((url==="/save"||url==="/score") && req.method==="POST" && (req.headers.origin||"")==="null"){
    res.writeHead(403,{"Content-Type":"application/json"});   // sealed-box runs can't write saves or leaderboards
    return res.end('{"ok":false,"err":"forbidden"}'); }
  if(url==="/save" && req.method==="POST"){
    if(!allow(ipOf(req),"save")){ res.writeHead(429,{"Content-Type":"application/json"}); return res.end('{"ok":false,"err":"slow down"}'); }
    let body=""; req.on("data",c=>{ body+=c; if(body.length>MAX_SAVE_BODY) req.destroy(); });
    req.on("end",()=>{ let ok=false;
      try{ const {id,state}=JSON.parse(body);
        if(SAVE_ID_RE.test(String(id||""))){
          if(state==null) delete saves[id];
          else {
            saves[id]=state;
            const keys=Object.keys(saves);
            if(keys.length>MAX_SAVES) delete saves[keys[0]];   // evict oldest — the store is capped, so the disk is too
          }
          ok=true; persistSaves();
        }
      }catch{}
      res.writeHead(200,{"Content-Type":"application/json"}); res.end(ok?'{"ok":true}':'{"ok":false}'); });
    return;
  }
  if(url==="/leaderboard"){ const u=new URL(req.url,"http://x");
    let scope=u.searchParams.get("scope")||"sp"; if(scope!=="mp"&&scope!=="all") scope="sp";
    let cat=u.searchParams.get("cat")||"money"; if(!["money","weapons","levels","wave","wins"].includes(cat)) cat="money";
    res.writeHead(200,{"Content-Type":"application/json"}); return res.end(JSON.stringify(lbTop(scope,cat))); }
  if(url==="/score" && req.method==="POST"){
    if(!allow(ipOf(req),"score")){ res.writeHead(429,{"Content-Type":"application/json"}); return res.end('{"ok":false,"err":"slow down"}'); }
    let body=""; req.on("data",c=>{ body+=c; if(body.length>2000) req.destroy(); });
    req.on("end",()=>{ try{ const d=JSON.parse(body);
        if(d.scope==="sp") lbSubmit("sp", d.name, d);   // mp entries are submitted by the server itself when a match ends
      }catch{}
      res.writeHead(200,{"Content-Type":"application/json"}); res.end('{"ok":true}'); });
    return;
  }
  if(ROUTES[url]){ stats.pageViews++;                              // count page loads (not assets)
    if(url==="/singleplayer"||url==="/play") stats.singleplayer++;
    if(url==="/multiplayer"||url==="/online") stats.multiplayer++;
    url = ROUTES[url]; }
  if(req.method!=="GET" && req.method!=="HEAD"){ res.writeHead(405,{"Content-Type":"application/json"}); return res.end('{"ok":false}'); }
  const safe = path.normalize(url).replace(/^(\.\.[/\\])+/,"");
  if(!STATIC_OK.has(safe)){ res.writeHead(404,{"Content-Type":"text/html; charset=utf-8"}); return res.end("<h1>404</h1><a href=\"/\">Back to Acid Siege</a>"); }
  const file = path.join(__dirname, safe);
  fs.readFile(file,(err,data)=>{
    if(err){ res.writeHead(404,{"Content-Type":"text/html; charset=utf-8"}); return res.end("<h1>404</h1><a href=\"/\">Back to Acid Siege</a>"); }
    const ext = path.extname(file);
    res.writeHead(200,{
      "Content-Type": MIME[ext] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Cache-Control": ext===".html" ? "no-cache" : "public, max-age=3600",
    });
    res.end(data);
  });
});

// ---- game rooms ----
let nextRoom = 1;
const MODES = {                                // humansNeeded, side assignment, bot side
  "1v1":   { need:2, sides:[0,1],     bot:-1 },
  "2v2":   { need:4, sides:[0,0,1,1], bot:-1 },
  "2v1bot":{ need:2, sides:[0,0],     bot:1  },
};
class Room {
  constructor(clients, mode, waves){
    this.id = nextRoom++; this.mode=mode; const cfg=MODES[mode];
    stats.matches++; console.log(`[match #${stats.matches}] ${mode} ${waves||"6"}w — ${stats.online} online`);
    this.game = new Game(); this.game.botSide = cfg.bot;
    this.game.maxWaves = (waves===0||waves==="inf") ? Infinity : (+waves||6);   // 6/20/50/100/∞
    if(cfg.bot>=0) this.game.players[cfg.bot].coins = this.game.botStartCash();   // the bot's own wallet, seeded by match length
    this.clients = clients;
    this.lastSeen = Date.now();   // idle-clock: rooms don't tick forever
    clients.forEach((c,i)=>{ c.room=this; c.side=cfg.sides[i];
      c.send(JSON.stringify({ t:"start", side:c.side, mode, waves:(this.game.maxWaves===Infinity?0:this.game.maxWaves), cols:COLS, rows:ROWS,
        palette:PALETTE, branches:ARSENAL.map(b=>({ name:b.name, col:b.col, tiers:b.tiers.slice() })) })); });
    this.timer = setInterval(()=>this.tick(), TICK_MS);
  }
  tick(){
    if(Date.now()-this.lastSeen > 5*60*1000){          // both players idle → don't tick forever
      console.log(`[room ${this.id}] idle timeout`);
      clearInterval(this.timer);
      for(const c of this.clients){ if(c.readyState===1) c.send(JSON.stringify({ t:"opponentLeft" })); c.room=null; }
      return;
    }
    try{ this.game.step(); if(this.game.botSide>=0) this.game.botStep(); }
    catch(e){ console.error('[sim] stepped over an error, sim continues:', e.message); }   // a single bad cell must never kill the server
    const msg = JSON.stringify({ t:"state", grid:this.game.rleGrid(), meta:this.game.meta() });
    for(const c of this.clients) if(c.readyState===1) c.send(msg);
    if(this.game.collapseAt && this.game.collapseAt>Date.now()-200 && !this.game.collapseSent){
      this.game.collapseSent=true;
      for(const c of this.clients) if(c.readyState===1) c.send(JSON.stringify({ t:"collapse" }));
    } else if(this.game.collapseAt && this.game.collapseAt<=Date.now()-200) this.game.collapseSent=false;
    if(this.game.over){                               // match decided — the SERVER reports the authoritative result
      clearInterval(this.timer);
      this.clients.forEach(c=>{
        if(!c.name) return;
        const p=this.game.players[c.side]||{};
        lbSubmit("mp", c.name, {
          money: Math.floor(p.coins||0),
          weapons: (p.unlocked ? p.unlocked.size : 0),
          levels: p.level|0,
          wave: this.game.wave|0,
          winInc: (this.game.winner===c.side ? 1 : 0),
        });
      });
    }
  }
  resign(side){ this.lastSeen=Date.now(); this.game.forfeit(side); }          // the resigning side loses; opponent wins
  input(side,m){
    this.lastSeen=Date.now();
    const g=this.game;
    if(m.t==="place"   && Number.isFinite(m.x) && Number.isFinite(m.y)) g.place(side, m.tool|0, m.x|0, m.y|0);
    else if(m.t==="unlock")  g.unlock(side, m.tool|0);
    else if(m.t==="sell")    g.sell(side, m.tool|0);
    else if(m.t==="upgrade") g.upgrade(side, m.what, m.tool|0);
  }
  broadcastChat(side,text){
    this.lastSeen=Date.now();
    const out = JSON.stringify({ t:"chat", from:"Team "+(side+1), text:String(text).slice(0,140) });
    for(const c of this.clients) if(c.readyState===1) c.send(out);
  }
  close(except){
    clearInterval(this.timer);
    for(const c of this.clients){ if(c!==except && c.readyState===1) c.send(JSON.stringify({ t:"opponentLeft" })); c.room=null; }
  }
}

// ---- matchmaking (per mode + wave length) ----
const queues = {};   // key "mode|waves" → [clients]
function dequeue(ws){ for(const k in queues){ const i=queues[k].indexOf(ws); if(i>=0) queues[k].splice(i,1); } }
function tryStart(mode,waves){
  const key=mode+"|"+waves, q=queues[key]||(queues[key]=[]), need=MODES[mode].need;
  if(q.length>=need){ new Room(q.splice(0,need), mode, waves); }
  else q.forEach(c=>{ if(c.readyState===1) c.send(JSON.stringify({ t:"waiting", mode, waves, have:q.length, need })); });
}
// ---- WebSockets: origin-checked, per-IP capped, flood-guarded ----
const MAX_WS_PER_IP = 4;
const wsConns = new Map();   // ip -> open socket count
function saneName(v){ return String(v||"").slice(0,16).replace(/[^\x20-\x7E]/g,"").trim() || "guest"; }
function dropConn(ip){ const n=(wsConns.get(ip)||1)-1; if(n>0) wsConns.set(ip,n); else wsConns.delete(ip); }
const wss = new WebSocketServer({ server });
wss.on("connection", (ws, req)=>{
  const ip = ipOf(req);
  if((wsConns.get(ip)||0) >= MAX_WS_PER_IP){ ws.close(1013, "too many connections"); return; }
  wsConns.set(ip, (wsConns.get(ip)||0)+1);
  const origin = req.headers.origin || "", host = req.headers.host || "";
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if(origin && !local && !origin.endsWith("://"+host)){   // browsers always send Origin — only OUR pages may connect
    ws.close(1008, "origin not allowed"); dropConn(ip); return;
  }
  ws.room=null; ws.side=-1; ws.name=null; ws.lastChat=0;
  ws.msgN=0; ws.msgWin=Date.now();
  stats.connections++; stats.online++; if(stats.online>stats.peakOnline) stats.peakOnline=stats.online;
  ws.on("message", buf=>{
    const now=Date.now();
    if(now-ws.msgWin>1000){ ws.msgWin=now; ws.msgN=0; }
    if(++ws.msgN>90) return;                     // flood guard (drag-painting is chatty; chat is not)
    let m; try{ m=JSON.parse(buf); }catch{ return; }
    if(m.t==="queue"){
      if(ws.room) return;
      ws.name = saneName(m.name);                // remembered so the SERVER can report the match result
      const mode = MODES[m.mode] ? m.mode : "1v1";
      const waves = [6,20,50,100,0].includes(m.waves) ? m.waves : 6;   // 0 = infinite
      dequeue(ws); (queues[mode+"|"+waves]||(queues[mode+"|"+waves]=[])).push(ws); tryStart(mode,waves);
    } else if(ws.room){
      if(m.t==="chat"){ if(now-ws.lastChat<700) return; ws.lastChat=now; ws.room.broadcastChat(ws.side, m.text); }
      else if(m.t==="resign") ws.room.resign(ws.side);
      else ws.room.input(ws.side, m);
    }
  });
  ws.on("close", ()=>{
    dropConn(ip);
    stats.online=Math.max(0,stats.online-1);
    dequeue(ws);
    if(ws.room) ws.room.close(ws);
  });
});

server.listen(PORT, ()=> console.log(`ACID SIEGE running on http://localhost:${PORT}`));
