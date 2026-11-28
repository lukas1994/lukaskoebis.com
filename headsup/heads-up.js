/* A deliberately small, host-authoritative heads-up Hold'em game. The relay
   forwards live messages only. The host's browser keeps the game in
   localStorage so either player can reload the page and carry on. */
(() => {
  const $ = (id) => document.getElementById(id);
  const suits = ["♠", "♥", "♦", "♣"], ranks = ["2","3","4","5","6","7","8","9","T","J","Q","K","A"];
  const BB = 10, START_STACK = 1000;
  const params = new URLSearchParams(location.search);
  const table = params.get("table");
  const relayOrigin = "wss://headsup-relay.lukas-koebis.workers.dev";
  const storeKey = (code) => `headsup:host:${code}`;
  let relay, gen = 0, attempt = 0, reconnectTimer, lastSeen = 0, relayHasPong = false;
  let isHost = false, hostState, viewState, tableCode, peerPresent = false, replaced = false, raiseKey = "";

  const card = (c, hidden = false) => {
    if (hidden) return '<div class="card back"></div>';
    if (!c) return '<div class="card empty"></div>';
    const red = c.s === "♥" || c.s === "♦";
    return `<div class="card ${red ? "red" : ""}"><span>${c.r}</span><span class="suit">${c.s}</span></div>`;
  };
  const money = (n) => n.toLocaleString("en-GB");
  const status = (text) => { $("connection-status").textContent = text; };
  const randomCode = () => crypto.randomUUID().replaceAll("-", "");
  const title = (v) => v[0].toUpperCase() + v.slice(1);

  /* ---------- host persistence ---------- */
  function saveHost() {
    try { localStorage.setItem(storeKey(tableCode), JSON.stringify({ savedAt: Date.now(), state: hostState })); } catch {}
  }
  function loadHost(code) {
    try { return JSON.parse(localStorage.getItem(storeKey(code)))?.state || null; } catch { return null; }
  }
  function pruneSaved() {
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith("headsup:host:")) continue;
        const saved = JSON.parse(localStorage.getItem(key));
        if (!saved || Date.now() - saved.savedAt > 3 * 86400e3) localStorage.removeItem(key);
      }
    } catch {}
  }

  /* ---------- game engine (host only) ---------- */
  function makeDeck() { return ranks.flatMap(r => suits.map(s => ({r,s}))).sort(() => crypto.getRandomValues(new Uint32Array(1))[0] / 2**32 - .5); }
  function blankGame() { return { hand: 0, dealer: 0, stacks:[START_STACK,START_STACK], board:[], hole:[[],[]], street:"waiting", pot:0, contrib:[0,0], currentBet:0, lastRaise:BB, turn:null, actions:0, lastAction:"Waiting for opponent…", result:null }; }
  function publicState(forSeat) {
    const s = structuredClone(hostState);
    delete s.deck;
    // Hole cards are only revealed when the hand actually went to showdown.
    const reveal = Boolean(s.result?.showdown);
    s.hole = [forSeat === 0 || reveal ? s.hole[0] : null, forSeat === 1 || reveal ? s.hole[1] : null];
    s.forSeat = forSeat;
    return s;
  }
  function send(message) { if (relay?.readyState === WebSocket.OPEN) relay.send(JSON.stringify(message)); }
  function sendState() { saveHost(); viewState = publicState(0); render(); send({type:"state", state:publicState(1)}); }

  const gameOver = (s) => s.stacks.some(n => n <= 0);
  function startHand() {
    const s = hostState;
    if (gameOver(s)) { s.stacks = [START_STACK, START_STACK]; s.hand = 0; }
    const deck = makeDeck(); s.hand++; s.dealer = (s.hand - 1) % 2; s.board=[]; s.hole=[[deck.pop(),deck.pop()],[deck.pop(),deck.pop()]]; s.deck=deck; s.street="pre-flop"; s.pot=0; s.contrib=[0,0]; s.currentBet=0; s.lastRaise=BB; s.actions=0; s.result=null;
    take(s.dealer, BB / 2); take(1-s.dealer, BB); s.currentBet = Math.max(...s.contrib); s.turn=s.dealer; s.lastAction = `${s.dealer === 0 ? "You" : "Opponent"} to act.`; sendState();
  }
  function take(player, amount) { const s=hostState, paid = Math.min(s.stacks[player], amount); s.stacks[player]-=paid; s.contrib[player]+=paid; s.pot+=paid; return paid; }
  function advanceStreet() {
    const s=hostState, order=["pre-flop","flop","turn","river"];
    if (s.street === "river") return showdown();
    // Someone is all-in: no more betting, run the board out.
    if (s.stacks.some(n => n === 0)) { while (s.board.length < 5) s.board.push(s.deck.pop()); s.street = "river"; return showdown(); }
    s.street=order[order.indexOf(s.street)+1]; while (s.board.length < (s.street === "flop" ? 3 : s.street === "turn" ? 4 : 5)) s.board.push(s.deck.pop());
    s.contrib=[0,0]; s.currentBet=0; s.lastRaise=BB; s.actions=0; s.turn=1-s.dealer; s.lastAction=`${title(s.street)} — ${s.turn===0 ? "your" : "opponent’s"} turn.`; sendState();
  }
  // Largest total a player can usefully bet this street: their stack or the opponent's, whichever is smaller.
  function raiseLimits(s, player) {
    const o = 1 - player;
    const max = Math.min(s.contrib[player] + s.stacks[player], s.contrib[o] + s.stacks[o]);
    const min = Math.min(s.currentBet + Math.max(BB, s.lastRaise || BB), max);
    return { min, max, canRaise: max > s.currentBet && s.stacks[o] > 0 };
  }
  function act(player, type, total) {
    const s=hostState; if (s.turn !== player || s.result) return;
    const o = 1 - player, call = Math.max(0, s.currentBet - s.contrib[player]);
    if (type === "fold") { s.stacks[o]+=s.pot; s.result={winner:o, folded:player, showdown:false}; s.turn=null; s.lastAction=`${player===0 ? "You fold" : "Opponent folds"}.`; return sendState(); }
    if (type === "call") {
      take(player, call);
      // Caller was short: return the part of the bet they couldn't match.
      if (s.contrib[player] < s.currentBet) { const extra = s.contrib[o] - s.contrib[player]; s.contrib[o]-=extra; s.stacks[o]+=extra; s.pot-=extra; s.currentBet=s.contrib[player]; }
      s.actions++; s.lastAction = call ? `${player===0 ? "You call" : "Opponent calls"} ${money(call)}.` : `${player===0 ? "You check" : "Opponent checks"}.`;
      if (s.actions >= 2) return advanceStreet();
      s.turn=o; return sendState();
    }
    if (type === "raise") {
      const { min, max, canRaise } = raiseLimits(s, player);
      if (!canRaise || !Number.isFinite(total)) return;
      total = Math.max(min, Math.min(max, Math.floor(total)));
      const prev = s.currentBet;
      take(player, total - s.contrib[player]); s.currentBet = s.contrib[player];
      if (s.currentBet - prev >= (s.lastRaise || BB)) s.lastRaise = s.currentBet - prev;
      s.actions=1; s.turn=o; s.lastAction=`${player===0 ? "You" : "Opponent"} ${prev ? "raise" : "bet"} to ${money(total)}.`; sendState();
    }
  }

  function showdown() {
    const s=hostState, a=score(s.hole[0].concat(s.board)), b=score(s.hole[1].concat(s.board)), cmp=compare(a,b);
    if (cmp===0) { s.stacks[0]+=Math.floor(s.pot/2); s.stacks[1]+=Math.ceil(s.pot/2); s.result={winner:null, showdown:true, hand:a.name}; }
    else { const winner=cmp>0?0:1; s.stacks[winner]+=s.pot; s.result={winner, showdown:true, hand:winner===0 ? a.name : b.name}; }
    s.turn=null; s.lastAction=""; sendState();
  }
  function score(cards) { let best=null; combinations(cards,5).forEach(hand => { const x=scoreFive(hand); if (!best || compare(x,best)>0) best=x; }); return best; }
  function combinations(a,n,start=0,p=[],out=[]) { if(p.length===n){out.push(p);return out;} for(let i=start;i<=a.length-(n-p.length);i++) combinations(a,n,i+1,p.concat(a[i]),out); return out; }
  function scoreFive(hand) {
    const vals=hand.map(c=>ranks.indexOf(c.r)+2).sort((a,b)=>b-a), counts={}; vals.forEach(v=>counts[v]=(counts[v]||0)+1);
    const groups=Object.entries(counts).map(([v,n])=>({v:+v,n})).sort((a,b)=>b.n-a.n||b.v-a.v);
    const flush=new Set(hand.map(c=>c.s)).size===1; const uniq=[...new Set(vals)].sort((a,b)=>b-a); let high=uniq[0]; const straight=uniq.length===5 && (uniq[0]-uniq[4]===4 || (uniq.join(",")==="14,5,4,3,2" && (high=5)));
    if(flush&&straight)return {v:[8,high],name:"straight flush"}; if(groups[0].n===4)return {v:[7,groups[0].v,groups[1].v],name:"four of a kind"}; if(groups[0].n===3&&groups[1].n===2)return {v:[6,groups[0].v,groups[1].v],name:"full house"}; if(flush)return {v:[5,...vals],name:"flush"}; if(straight)return {v:[4,high],name:"straight"}; if(groups[0].n===3)return {v:[3,groups[0].v,...groups.slice(1).map(g=>g.v)],name:"three of a kind"}; if(groups[0].n===2&&groups[1].n===2)return {v:[2,groups[0].v,groups[1].v,groups[2].v],name:"two pair"}; if(groups[0].n===2)return {v:[1,groups[0].v,...groups.slice(1).map(g=>g.v)],name:"a pair"}; return {v:[0,...vals],name:"high card"};
  }
  function compare(a,b) { for(let i=0;i<Math.max(a.v.length,b.v.length);i++){const d=(a.v[i]||0)-(b.v[i]||0);if(d)return Math.sign(d);}return 0; }

  /* ---------- rendering ---------- */
  function render() {
    renderConnection();
    const s=viewState; if (!s) return; $("lobby").hidden=true; $("game").hidden=false; $("hand-label").textContent=s.hand ? `Hand ${s.hand} · ${title(s.street)}` : "Waiting";
    const mine=s.forSeat, opp=1-mine; $("your-stack").textContent=`${money(s.stacks[mine])} chips`; $("opponent-stack").textContent=`${money(s.stacks[opp])} chips`; $("your-role").textContent=s.dealer===mine?"D · SB":"BB"; $("opponent-role").textContent=s.dealer===opp?"D · SB":"BB";
    $("your-cards").innerHTML=(s.hole[mine]||[]).map(c=>card(c)).join("") || card(null)+card(null);
    const oppMucked = s.result && s.result.folded === opp;
    $("opponent-cards").innerHTML = s.hole[opp] ? s.hole[opp].map(c=>card(c)).join("") : (s.hand && !oppMucked ? card(null,true)+card(null,true) : card(null)+card(null));
    $("board").innerHTML=[...s.board,...Array(5-s.board.length).fill(null)].map(c=>card(c)).join(""); $("pot").textContent=money(s.pot); $("you-bet").textContent=s.contrib[mine]&&!s.result?`Bet ${money(s.contrib[mine])}`:""; $("opponent-bet").textContent=s.contrib[opp]&&!s.result?`Bet ${money(s.contrib[opp])}`:"";
    $("game-status").textContent=statusForViewer(s,mine); $("game-status").className="game-status"+(s.result?" winner":"");
    // The guest can only act while the host is reachable; the host's actions are local.
    const canAct = isHost || (relay?.readyState === WebSocket.OPEN && peerPresent);
    const mineTurn=s.turn===mine&&!s.result&&canAct; $("actions").hidden=!mineTurn;
    const canDeal=Boolean(s.result && isHost); $("new-hand").hidden=!canDeal; $("new-hand").textContent = gameOver(s) ? "Start a new game" : "Deal next hand";
    if (mineTurn) renderActions(s, mine);
  }
  function renderActions(s, mine) {
    const call=Math.max(0,s.currentBet-s.contrib[mine]);
    $("check-call").textContent=call?`Call ${money(Math.min(call, s.stacks[mine]))}`:"Check";
    const { min, max, canRaise } = raiseLimits(s, mine);
    $("raise-box").hidden = !canRaise;
    if (!canRaise) return;
    const key = `${s.hand}-${s.street}-${s.currentBet}-${s.turn}`;
    // Pot-sized raise: call first, then raise by the size of the pot after the call.
    const potAfterCall = s.pot + call;
    for (const button of document.querySelectorAll("[data-pot]")) {
      const f = button.dataset.pot, amount = f === "all" ? max : Math.max(min, Math.min(max, Math.round(s.currentBet + +f * potAfterCall)));
      button.dataset.amount = amount;
      button.querySelector("small").textContent = amount === max ? `${money(amount)} · all-in` : money(amount);
    }
    const input = $("raise"); input.min = min; input.max = max;
    if (key !== raiseKey) { raiseKey = key; input.value = min; }
    $("raise-verb").textContent = s.currentBet ? "Raise to" : "Bet";
    updateRaise();
  }
  function updateRaise() {
    const input = $("raise"), value = Math.floor(+input.value), min = +input.min, max = +input.max;
    const ok = Number.isFinite(value) && value >= min && value <= max;
    $("raise-submit").disabled = !ok;
    $("raise-submit").textContent = ok ? `${$("raise-verb").textContent} ${money(value)}${value === max ? " (all-in)" : ""}` : `${money(min)}–${money(max)}`;
    for (const button of document.querySelectorAll("[data-pot]")) button.classList.toggle("selected", +button.dataset.amount === value);
  }
  function statusForViewer(s, mine) {
    if (s.result) {
      const r = s.result, won = r.winner === mine;
      if (!r.showdown) return r.folded === mine ? "You fold. Opponent wins the pot." : "Opponent folds. You win the pot.";
      if (r.winner === null) return `Split pot — ${r.hand}.`;
      return `${won ? "You win" : "Opponent wins"} with ${r.hand}.` + (gameOver(s) ? (won ? " Game over — you win!" : " Game over.") : "");
    }
    if (s.turn === null) return s.lastAction;
    return s.turn === mine ? "Your turn." : "Opponent’s turn.";
  }
  function renderConnection() {
    const pill = $("connection-pill"), open = relay?.readyState === WebSocket.OPEN;
    let text;
    if (replaced) text = "Opened in another tab";
    else if (!open) text = "Reconnecting…";
    else if (!peerPresent) text = isHost ? "Opponent disconnected — they can reopen the link" : "Waiting for host…";
    else text = "Connected";
    pill.textContent = text; pill.classList.toggle("warn", text !== "Connected");
  }

  /* ---------- connection ---------- */
  function setupHost() {
    tableCode=randomCode(); isHost=true; hostState=blankGame(); saveHost();
    // Reloading this URL in this browser resumes the saved game as host.
    history.replaceState(null, "", `${location.pathname}?table=${tableCode}`);
    showShareBox(); status("Creating your table…"); connect();
  }
  function showShareBox() {
    $("host-options").hidden=true; $("join-options").hidden=true;
    $("share-link").value=`${location.origin}${location.pathname}?table=${tableCode}`; $("share-box").hidden=false;
  }
  function setupGuest() {
    tableCode=table; $("host-options").hidden=true; $("join-options").hidden=false; $("table-code").textContent=table; status("Connecting to table…"); connect();
  }
  function connect() {
    clearTimeout(reconnectTimer);
    const myGen = ++gen;
    if (relay) { try { relay.close(); } catch {} }
    const ws = relay = new WebSocket(`${relayOrigin}/table/${encodeURIComponent(tableCode)}?role=${isHost ? "host" : "guest"}`);
    const mine = (fn) => (event) => { if (myGen === gen) fn(event); };
    ws.addEventListener("open", mine(() => {
      attempt = 0; lastSeen = Date.now(); ws.send("ping");
      if (isHost) { send({type:"host-ready"}); if (hostState.hand) sendState(); else status("Table ready — waiting for your opponent."); }
      else { send({type:"join"}); status("Connected — waiting for the host to deal."); }
      render();
    }));
    ws.addEventListener("message", mine((event) => {
      lastSeen = Date.now();
      if (event.data === "pong") { relayHasPong = true; return; }
      let data; try { data=JSON.parse(event.data); } catch { return; }
      if (data.type === "presence") {
        peerPresent = data.host !== undefined ? (isHost ? data.guest : data.host) : data.count >= 2;
        if (isHost && peerPresent && hostState.hand) sendState();
        return render();
      }
      if (isHost) {
        if (data.type === "join") { peerPresent = true; if (!hostState.hand) startHand(); else sendState(); }
        else if (data.type === "action") act(1, data.action, data.total);
      } else {
        if (data.type === "host-ready") { peerPresent = true; send({type:"join"}); render(); }
        else if (data.type === "state") { peerPresent = true; viewState = data.state; render(); }
      }
    }));
    ws.addEventListener("close", mine((event) => {
      relay = null; peerPresent = false;
      if (event.code === 4000) { replaced = true; render(); return; }
      render(); scheduleReconnect();
    }));
  }
  function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, Math.min(5000, 500 * 2 ** attempt++));
  }
  // Heartbeat: keeps idle connections from being dropped and notices dead ones.
  setInterval(() => {
    if (!tableCode || replaced) return;
    if (relay?.readyState === WebSocket.OPEN) {
      relay.send("ping");
      if (relayHasPong && Date.now() - lastSeen > 50000) connect();
    }
  }, 20000);
  // Phones kill sockets in the background; check as soon as the page is back.
  function wake() {
    if (!tableCode || replaced) return;
    if (!relay || relay.readyState > WebSocket.OPEN) return connect();
    if (relay.readyState !== WebSocket.OPEN) return;
    const sentAt = Date.now(); relay.send("ping");
    if (relayHasPong) setTimeout(() => { if (lastSeen < sentAt) connect(); }, 4000);
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") wake(); });
  addEventListener("online", wake);
  addEventListener("pageshow", (e) => { if (e.persisted) wake(); });

  /* ---------- controls ---------- */
  function localAction(action,total){ if(isHost) act(0,action,total); else send({type:"action",action,total}); }
  $("create-table").addEventListener("click",setupHost);
  $("copy-link").addEventListener("click",async()=>{await navigator.clipboard.writeText($("share-link").value); $("copy-link").textContent="Copied"; setTimeout(()=>$("copy-link").textContent="Copy",1500);});
  $("fold").onclick=()=>localAction("fold");
  $("check-call").onclick=()=>localAction("call");
  for (const button of document.querySelectorAll("[data-pot]")) button.onclick=()=>{ $("raise").value=button.dataset.amount; updateRaise(); };
  $("raise").oninput=updateRaise;
  $("raise").onkeydown=(e)=>{ if (e.key === "Enter" && !$("raise-submit").disabled) $("raise-submit").click(); };
  $("raise-submit").onclick=()=>localAction("raise",Math.floor(+$("raise").value));
  $("new-hand").onclick=()=>{if(isHost&&hostState?.result)startHand();};

  pruneSaved();
  if (table) {
    // This browser created the table: resume as host (test the guest side in a private window).
    const saved = loadHost(table);
    if (saved) {
      tableCode = table; isHost = true; hostState = saved;
      if (hostState.hand) { viewState = publicState(0); render(); } else showShareBox();
      status("Reconnecting to your table…"); connect();
    } else setupGuest();
  }
})();
