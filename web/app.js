// Page side of the player: file choice, touch and mouse input, sound and video.
{
  const $ = (id) => document.getElementById(id);
  const home = $("home"), game = $("game"), stage = $("stage"), screen = $("screen"), video = $("video");
  const status = $("status"), bar = $("bar"), play = $("play"), choose = $("choose"), forget = $("forget");
  const worker = new Worker("engine.js");
  const send = (type, fields = {}, transfer = []) => worker.postMessage({ type, ...fields }, transfer);
  const steward = window.stewardPanel(send);
  const heldKeys = new Set();
  const input = (event, fields) => {
    if (event === "keydown") heldKeys.add(fields.key);
    if (event === "keyup") heldKeys.delete(fields.key);
    send("input", { event, ...fields });
  };

  // ------------------------------------------------------------ home screen
  let blob = null;
  let savedGames = 0;
  let offer = ""; // What the server has for a signed-in visitor, if anything.
  const framed = window.parent !== window;
  let state = "home"; // home, starting, playing, over

  function showChoices(message) {
    status.textContent = message;
    bar.hidden = true;
    play.hidden = !blob;
    choose.hidden = false;
    choose.textContent = blob ? "Use another file" : "Choose game file";
    forget.hidden = !blob || blob.kept !== true;
    $("download").hidden = !offer || Boolean(blob);
    $("download").textContent = offer === "login" ? "Sign in" : "Download the game";
    // A page inside another page may not hand files out, but can take them in.
    $("backup").hidden = !savedGames || framed;
    $("restore").hidden = false;
  }
  function busy(message) {
    for (const id of ["play", "choose", "forget", "download", "backup", "restore"]) $(id).hidden = true;
    bar.hidden = false;
    status.textContent = message;
  }
  const askForDownload = navigator.standalone === false
    ? "To play offline on this iPad, first tap Share, then Add to Home Screen. Open Red Cliffs from there and download the game once."
    : "Download the game once. After that it plays on this device without internet.";
  const askForFile = "Choose dragonthrone.dtpack, the file made from your own copy of the game. It stays on this device.";
  const megabytes = (bytes) => `${Math.round(bytes / 1e6)} MB`;

  choose.onclick = () => $("file").click();
  $("file").onchange = ({ target }) => {
    const file = target.files[0];
    target.value = "";
    if (!file) return;
    blob = { file };
    busy("Copying the game to this device");
    bar.value = 0;
    navigator.storage?.persist?.().catch(() => {});
    send("store", { blob: file });
  };
  let awake = null;
  $("download").onclick = () => {
    if (offer === "login") { location.href = "login"; return; }
    navigator.wakeLock?.request("screen").then((lock) => { awake = lock; }, () => {});
    busy("Downloading the game");
    navigator.storage?.persist?.().catch(() => {});
    send("download");
  };
  forget.onclick = () => {
    status.textContent = "Removing the game file";
    send("forget");
  };

  $("backup").onclick = () => send("exportSaves");
  async function handOver(data) {
    const name = `red-cliffs-saves-${new Date().toISOString().slice(0, 10)}.dtsaves`;
    const file = new File([data], name, { type: "application/octet-stream" });
    // Home Screen apps on iPad cannot download, but can open the share sheet.
    if (matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; }
      catch (error) { if (error.name === "AbortError") return; }
    }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(file);
    link.download = name;
    link.click();
    later(60000, () => URL.revokeObjectURL(link.href));
  }
  $("restore").onclick = () => $("backup-file").click();
  $("backup-file").onchange = ({ target }) => {
    const file = target.files[0];
    target.value = "";
    if (!file) return;
    busy("Restoring saved games");
    bar.removeAttribute("value");
    send("importSaves", { blob: file });
  };

  play.onclick = () => {
    if (!blob || state !== "home") return;
    state = "starting";
    busy("Starting");
    bar.removeAttribute("value");
    sound.unlock();
    const canvas = screen.transferControlToOffscreen();
    send("start", { blob: blob.file, canvas }, [canvas]);
  };

  function endGame(message, saved = true) {
    state = "over";
    sound.silence();
    video.hidden = true;
    video.pause();
    game.hidden = true;
    home.hidden = false;
    bar.hidden = true;
    for (const id of ["choose", "forget", "backup", "restore"]) $(id).hidden = true;
    status.textContent = saved ? message
      : `${message} Your latest saves could not be kept on this device. Back them up before you start again.`;
    $("backup").hidden = saved || framed;
    play.hidden = false;
    play.textContent = "Start again";
    play.onclick = () => location.reload();
  }

  let noticeTimer = 0;
  function notice(message) {
    $("notice").textContent = message;
    $("notice").hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { $("notice").hidden = true; }, 9000);
  }

  const files = new Map();
  let nextFile = 1;
  const readFile = (path) => new Promise((resolve) => {
    files.set(nextFile, resolve);
    send("file", { id: nextFile++, path });
  });

  worker.onmessage = ({ data }) => {
    switch (data.type) {
      case "found":
        blob = data.blob ? { file: data.blob, kept: true } : null;
        savedGames = data.saves;
        offer = data.offer;
        showChoices((blob ? `Ready to play. The game takes ${megabytes(blob.file.size)} on this device.`
          : offer === "login" ? "Sign in to download the game."
            : offer ? askForDownload : askForFile)
          + (data.keepsSaves ? "" : " This browser is not keeping saves for this page, so they will be lost when you close it."));
        break;
      case "stored":
        awake?.release().catch(() => {});
        awake = null;
        offer = data.offer;
        blob = data.blob ? { file: data.blob, kept: data.kept } : null;
        if (!blob) showChoices(data.reason);
        else if (data.kept) showChoices("Ready to play. The game is kept on this device, so you can start it from here next time.");
        else showChoices(`Ready to play, but the game was not kept (${data.reason}). You will need the file again next time.`);
        break;
      case "backup": handOver(data.blob); break;
      case "restored":
        if (data.reason) { showChoices(data.reason); break; }
        savedGames = data.saves;
        showChoices(`Saved games restored. This device now has ${savedGames}.`);
        break;
      case "progress":
        status.textContent = data.text;
        bar.hidden = false;
        if (data.value === undefined) bar.removeAttribute("value");
        else bar.value = data.value;
        break;
      case "started":
        state = "playing";
        home.hidden = true;
        game.hidden = false;
        steward.start();
        layout();
        break;
      case "size": size = data; layout(); break;
      case "media": for (const line of data.lines) media(line); break;
      case "file": files.get(data.id)?.(data.bytes); files.delete(data.id); break;
      case "steward": steward.report(data); break;
      case "faster": // The game is here, but the faster engine needs a new sign-in.
        if (state !== "home" || !blob) break;
        offer = "login";
        $("download").textContent = "Sign in for the faster version";
        $("download").hidden = false;
        break;
      case "notice": notice(data.text); break;
      case "stats":
        $("stats").textContent = `${data.fps.toFixed(0)} fps, ${data.busy.toFixed(1)} ms per frame, ${data.mips.toFixed(0)} MIPS, ${megabytes(data.memory)}`;
        window.playerStats = data;
        break;
      case "exit": endGame(data.saved ? "The game has closed. Your saved games are kept on this device." : "The game has closed.", data.saved); break;
      case "crash": endGame(`The game stopped: ${data.text}.`, data.saved); break;
    }
  };
  worker.onerror = (event) => endGame(`The player could not start: ${event.message || "engine.js did not load"}`);

  // ----------------------------------------------------------------- layout
  let size = { width: 640, height: 480 };
  let scale = 1;
  let videoRect = null;
  function layout() {
    const { clientWidth, clientHeight } = stage;
    scale = Math.min(clientWidth / size.width, clientHeight / size.height) || 1;
    const left = (clientWidth - size.width * scale) / 2;
    const top = (clientHeight - size.height * scale) / 2;
    place(screen, left, top, size.width * scale, size.height * scale);
    if (videoRect) {
      const [l, t, r, b] = videoRect;
      place(video, left + l * scale, top + t * scale, (r - l) * scale, (b - t) * scale);
    }
  }
  const place = (element, left, top, width, height) => Object.assign(element.style, {
    left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`,
  });
  new ResizeObserver(layout).observe(stage);

  function point(event) {
    const box = screen.getBoundingClientRect();
    const clamp = (value, max) => Math.max(0, Math.min(max - 1, Math.round(value)));
    return {
      x: clamp((event.clientX - box.left) / scale, size.width),
      y: clamp((event.clientY - box.top) / scale, size.height),
    };
  }

  // ------------------------------------------------------------------ mouse
  // The game reads the pointer once per drawn frame, so a tap has to move,
  // press and release with a frame or two in between.
  const STEP = 50;
  const HOLD = 420;
  const SLOP = 12;
  const EDGE = 14;
  const later = (ms, run) => setTimeout(run, ms);
  let taps = Promise.resolve();
  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  function tap(at, right) {
    taps = taps.then(async () => {
      input("move", at);
      await wait(STEP);
      input("down", { ...at, right });
      await wait(STEP);
      input("up", { ...at, right });
      await wait(STEP / 2);
      restPointer(at);
    });
  }
  // A finger that lifts at the border would leave the map scrolling forever.
  function restPointer({ x, y }) {
    const inside = {
      x: Math.max(EDGE, Math.min(size.width - 1 - EDGE, x)),
      y: Math.max(EDGE, Math.min(size.height - 1 - EDGE, y)),
    };
    if (inside.x !== x || inside.y !== y) input("move", inside);
  }
  function ring(event) {
    const box = stage.getBoundingClientRect();
    const element = $("ring");
    element.style.left = `${event.clientX - box.left}px`;
    element.style.top = `${event.clientY - box.top}px`;
    element.classList.remove("on");
    void element.offsetWidth;
    element.classList.add("on");
  }

  const order = $("order");
  const ordering = () => order.getAttribute("aria-pressed") === "true";
  order.onclick = () => order.setAttribute("aria-pressed", String(!ordering()));

  // Browsers report a second mouse button only through `buttons`.
  let mouseButtons = 0;
  let mouseAt = { x: 0, y: 0 };
  function mouse(at, buttons) {
    mouseAt = at;
    input("move", at);
    for (const [bit, right] of [[1, false], [2, true]]) {
      if ((buttons ^ mouseButtons) & bit) input(buttons & bit ? "down" : "up", { ...at, right });
    }
    mouseButtons = buttons & 3;
  }

  const touches = new Map();
  let gesture = null; // { kind: "press" | "drag" | "pan" | "done", ... }

  stage.addEventListener("pointerdown", (event) => {
    if (state !== "playing") return;
    event.preventDefault();
    if (document.activeElement !== document.body) document.activeElement?.blur(); // the keyboard goes back to the game
    try { stage.setPointerCapture(event.pointerId); } catch { /* the pointer is already gone */ }
    video.muted = !sound.on;
    sound.revive();
    if (film) return press(27); // The game skips videos on Esc only; a tablet has no key for it.
    if (event.pointerType !== "touch") return mouse(point(event), event.buttons);
    touches.set(event.pointerId, event);
    if (touches.size === 1) {
      gesture = { kind: "press", start: event, at: point(event) };
      input("move", gesture.at);
      gesture.timer = later(HOLD, () => {
        ring(event);
        tap(gesture.at, true);
        gesture = { kind: "done" };
      });
    } else if (touches.size === 2 && gesture && gesture.kind !== "done") {
      clearTimeout(gesture.timer);
      if (gesture.kind === "drag") input("up", { ...gesture.last, right: false });
      restPointer(gesture.last || gesture.at);
      gesture = { kind: "pan", from: centre() };
    }
  });

  stage.addEventListener("pointermove", (event) => {
    if (state !== "playing") return;
    if (event.pointerType !== "touch") return mouse(point(event), film ? mouseButtons : event.buttons);
    if (!touches.has(event.pointerId)) return;
    touches.set(event.pointerId, event);
    if (!gesture) return;
    if (gesture.kind === "press") {
      const { start } = gesture;
      if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < SLOP) return;
      clearTimeout(gesture.timer);
      input("down", { ...gesture.at, right: false });
      gesture = { kind: "drag", last: point(event) };
      input("move", gesture.last);
    } else if (gesture.kind === "drag") {
      gesture.last = point(event);
      input("move", gesture.last);
    } else if (gesture.kind === "pan") pan();
  });

  function release(event) {
    if (state !== "playing") return;
    sound.revive();
    if (event.pointerType !== "touch") return mouse(point(event), event.buttons);
    if (!touches.delete(event.pointerId) || !gesture) return;
    if (gesture.kind === "press") {
      clearTimeout(gesture.timer);
      if (event.type === "pointerup") tap(gesture.at, ordering());
      else restPointer(gesture.at);
      gesture = null;
    } else if (gesture.kind === "drag") {
      const { last } = gesture;
      input("up", { ...last, right: false });
      later(STEP, () => restPointer(last));
      gesture = null;
    } else if (gesture.kind === "pan") {
      steer(0, 0);
      gesture = { kind: "done" };
    }
    if (!touches.size) gesture = null;
  }
  stage.addEventListener("pointerup", release);
  stage.addEventListener("pointercancel", release);
  stage.addEventListener("contextmenu", (event) => event.preventDefault());

  // Two fingers move the map like a sheet of paper, through the arrow keys.
  const centre = () => {
    const all = [...touches.values()];
    return {
      x: all.reduce((sum, touch) => sum + touch.clientX, 0) / all.length,
      y: all.reduce((sum, touch) => sum + touch.clientY, 0) / all.length,
    };
  };
  const steering = new Set();
  let settle = 0;
  function steer(x, y) {
    const wanted = new Set([x < 0 && 37, y < 0 && 38, x > 0 && 39, y > 0 && 40].filter(Boolean));
    for (const key of steering) if (!wanted.has(key)) { input("keyup", { key }); steering.delete(key); }
    for (const key of wanted) if (!steering.has(key)) { input("keydown", { key }); steering.add(key); }
  }
  function pan() {
    const now = centre();
    const dx = now.x - gesture.from.x;
    const dy = now.y - gesture.from.y;
    if (Math.hypot(dx, dy) < 6) return;
    const far = Math.max(Math.abs(dx), Math.abs(dy));
    steer(Math.abs(dx) > far * 0.4 ? -Math.sign(dx) : 0, Math.abs(dy) > far * 0.4 ? -Math.sign(dy) : 0);
    gesture.from = now;
    clearTimeout(settle);
    settle = later(120, () => steer(0, 0));
  }

  // --------------------------------------------------------------- keyboard
  const CHARS = { Enter: 13, Backspace: 8, Escape: 27, Tab: 9 };
  const typing = $("typing");
  addEventListener("keydown", (event) => {
    if (state !== "playing" || event.target === typing || steward.owns(event.target) || event.metaKey) return;
    // Someone moving through the buttons with Tab gets to press them.
    if (event.target.matches?.("#tools button:focus-visible") && ["Enter", " ", "Tab"].includes(event.key)) return;
    if (event.key === "F2" && event.shiftKey) { $("stats").hidden = !$("stats").hidden; return; }
    event.preventDefault();
    if (!event.repeat || event.key.startsWith("Arrow") || CHARS[event.key]) input("keydown", { key: event.keyCode });
    if (event.key.length === 1 && !event.ctrlKey && !event.altKey) input("char", { key: event.key.charCodeAt(0) });
    else if (CHARS[event.key]) input("char", { key: CHARS[event.key] });
  });
  addEventListener("keyup", (event) => {
    if (state === "playing" && heldKeys.has(event.keyCode)) input("keyup", { key: event.keyCode });
  });
  // Nobody tells the page about keys let go while it is not in front.
  function letGo() {
    if (state !== "playing") return;
    for (const key of [...heldKeys]) input("keyup", { key });
    steering.clear();
    for (const button of document.querySelectorAll("[data-hold]")) button.setAttribute("aria-pressed", "false");
    if (mouseButtons) mouse(mouseAt, 0);
  }
  addEventListener("blur", letGo);

  function press(key) {
    input("keydown", { key });
    if (key === 13 || key === 8 || key === 27) input("char", { key });
    later(STEP * 2, () => input("keyup", { key }));
  }
  for (const button of document.querySelectorAll("[data-key]")) button.onclick = () => press(Number(button.dataset.key));
  for (const button of document.querySelectorAll("[data-hold]")) {
    button.onclick = () => {
      const on = button.getAttribute("aria-pressed") !== "true";
      button.setAttribute("aria-pressed", String(on));
      input(on ? "keydown" : "keyup", { key: Number(button.dataset.hold) });
    };
  }
  // A clicked button gives the keyboard back to the game; one reached with Tab keeps it.
  $("tools").addEventListener("click", (event) => { if (event.detail > 0) event.target.closest("button")?.blur(); });
  // The on-screen keyboard only opens for a focused field, so type through one.
  $("keys").onclick = () => { typing.value = " "; typing.focus(); };
  typing.addEventListener("beforeinput", (event) => {
    event.preventDefault();
    if (event.inputType.startsWith("delete")) press(8);
    else if (event.inputType === "insertLineBreak") { press(13); typing.blur(); }
    else if (event.data) input("text", { text: event.data });
  });
  typing.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); press(13); typing.blur(); }
  });

  $("full").onclick = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else (document.documentElement.requestFullscreen?.() || Promise.reject())
      .catch(() => notice("Full screen is not available here. On an iPad, add this page to the Home Screen instead."));
  };
  document.addEventListener("visibilitychange", () => {
    if (state !== "playing") return;
    if (document.hidden) letGo();
    send("pause", { value: document.hidden });
    sound.pause(document.hidden);
    if (!video.hidden) { if (document.hidden) video.pause(); else video.play().catch(() => {}); }
  });
  addEventListener("pagehide", () => send("pause", { value: true }));
  addEventListener("pageshow", (event) => { if (event.persisted) send("pause", { value: false }); });

  // ------------------------------------------------------------------ sound
  const gainOf = (hundredthDb) => Math.min(1, 10 ** (Number(hundredthDb) / 2000));
  const sound = {
    context: null, master: null, library: null, voices: new Map(), turn: new Map(), on: true,
    unlock() {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) return;
      this.context = new Context();
      this.master = this.context.createGain();
      this.master.connect(this.context.destination);
      this.context.resume();
      // Elements that first play inside a tap may play again later on iPad.
      this.music = new Audio();
      this.musicGain = this.context.createGain();
      this.context.createMediaElementSource(this.music).connect(this.musicGain).connect(this.master);
      this.music.onended = () => { this.wanted = false; send("mediaEvent", { kind: 0 }); };
      this.music.play().catch(() => {});
      video.play().catch(() => {});
    },
    // snd.lib: 0x20c header, 200 sounds of 0x598 bytes, 400 names of 0x10c, WAVs.
    parse(bytes) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      const name = (at) => {
        let end = at;
        while (end < at + 0x104 && bytes[end]) end++;
        return String.fromCharCode(...bytes.subarray(at, end)).toLowerCase();
      };
      const names = 0x20c + 200 * 0x598;
      const data = names + 400 * 0x10c;
      const waves = new Map();
      for (let i = 0; i < 400; i++) {
        const at = names + i * 0x10c;
        if (bytes[at]) waves.set(name(at), data + view.getUint32(at + 0x108, true));
      }
      const sounds = [];
      for (let i = 0; i < 200; i++) {
        const at = 0x20c + i * 0x598;
        const variants = [];
        for (let k = 0; k < 5; k++) {
          const start = waves.get(name(at + 0x84 + k * 0x104));
          if (start !== undefined) variants.push({ start, size: view.getUint32(start + 4, true) + 8, buffer: null });
        }
        sounds.push({ channels: Math.max(1, view.getUint32(at, true)), variants });
      }
      return { bytes, sounds };
    },
    async wave(variant) {
      if (!variant.buffer) {
        const copy = this.library.bytes.slice(variant.start, variant.start + variant.size).buffer;
        variant.buffer = this.context.decodeAudioData(copy);
      }
      return variant.buffer;
    },
    async start(id, restart, loop, level) {
      const entry = this.library?.sounds[id];
      if (!this.context || !entry?.variants.length) return;
      const playing = this.voices.get(id) || [];
      if (playing.length >= entry.channels) {
        if (!restart) return;
        this.end(playing.shift());
      }
      const turn = this.turn.get(id) || 0;
      this.turn.set(id, (turn + 1) % entry.variants.length);
      const voice = { stopped: false };
      playing.push(voice);
      this.voices.set(id, playing);
      const drop = () => {
        const at = playing.indexOf(voice);
        if (at >= 0) playing.splice(at, 1);
      };
      try {
        const buffer = await this.wave(entry.variants[turn]);
        if (voice.stopped) return;
        voice.source = this.context.createBufferSource();
        voice.source.buffer = buffer;
        voice.source.loop = loop;
        voice.source.onended = drop;
        voice.gain = this.context.createGain();
        voice.gain.gain.value = level;
        voice.source.connect(voice.gain).connect(this.master);
        voice.source.start();
      } catch (error) { console.warn("sound", id, error); drop(); }
    },
    end(voice) {
      if (!voice) return;
      voice.stopped = true;
      try { voice.source?.stop(); } catch { /* already over */ }
    },
    stop(id) { for (const voice of (this.voices.get(id) || []).splice(0)) this.end(voice); },
    async playMusic(path, level) {
      const ticket = this.ticket = {};
      this.music?.pause();
      const bytes = await readFile(path);
      if (ticket !== this.ticket) return;
      if (!bytes || !this.music) return send("mediaEvent", { kind: 0 });
      URL.revokeObjectURL(this.music.src);
      this.musicGain.gain.value = level;
      this.music.src = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
      this.wanted = true;
      this.music.play().catch((error) => {
        if (ticket !== this.ticket || error.name === "AbortError" || error.name === "NotAllowedError") return;
        this.wanted = false;
        console.warn("music", path, error);
        send("mediaEvent", { kind: 0 });
      });
    },
    stopMusic() { this.ticket = null; this.wanted = false; this.music?.pause(); },
    // iPadOS may refuse to restart sound by itself after a call or a switch of app.
    revive() {
      if (!this.context) return;
      if (this.context.state !== "running") this.context.resume().catch(() => {});
      if (this.wanted && this.music.paused) this.music.play().catch(() => {});
    },
    silence() {
      this.stopMusic();
      for (const id of this.voices.keys()) this.stop(id);
    },
    pause(value) {
      if (!this.context) return;
      if (value) { this.music.pause(); this.context.suspend(); }
      else this.revive();
    },
  };
  $("sound").onclick = () => {
    sound.on = !sound.on;
    $("sound").setAttribute("aria-pressed", String(sound.on));
    if (sound.master) sound.master.gain.value = sound.on ? 1 : 0;
    video.volume = sound.on ? 1 : 0;
  };
  window.playerSound = sound;

  let film = null;
  async function playVideo(path, rect) {
    const ticket = film = {};
    const bytes = await readFile(path);
    if (ticket !== film) return;
    const finish = () => { if (ticket === film) { stopVideo(); send("mediaEvent", { kind: 1 }); } };
    if (!bytes) return finish();
    videoRect = rect.map(Number);
    video.src = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
    video.hidden = false;
    video.onended = video.onerror = finish;
    video.ontimeupdate = () => send("mediaEvent", { kind: 2, seconds: video.currentTime });
    layout();
    try { await video.play(); }
    catch (error) {
      if (ticket !== film) return;
      if (error.name === "AbortError") return;
      video.muted = true; // Not allowed with sound yet: show it, and unmute on the next tap.
      video.play().catch(finish);
    }
  }
  function stopVideo() {
    film = null;
    videoRect = null;
    video.onended = video.onerror = video.ontimeupdate = null;
    video.hidden = true;
    video.pause();
    if (video.src) URL.revokeObjectURL(video.src);
    video.removeAttribute("src");
    video.load();
  }

  function media([kind, ...args]) {
    switch (kind) {
      case "lib": readFile(args[0]).then((bytes) => { if (bytes) sound.library = sound.parse(bytes); }); break;
      case "wav": sound.start(Number(args[0]), args[1] !== "0", args[2] === "1", gainOf(args[3])); break;
      case "wavstop": sound.stop(Number(args[0])); break;
      case "mp3": sound.playMusic(args[0], gainOf(args[1])); break;
      case "mp3stop": sound.stopMusic(); break;
      case "video": playVideo(args[0], args.slice(1)); break;
      case "videostop": stopVideo(); break;
      case "release": sound.silence(); break;
    }
  }

  // ----------------------------------------------------------------- start
  if (!screen.transferControlToOffscreen || !window.WebAssembly) {
    status.textContent = "This browser is too old for the player. Use Safari on iPadOS 17 or later, or a current Chrome, Edge or Firefox.";
  } else send("find", { wasm: new URL("wemu.wasm", document.baseURI).href });
  try { navigator.serviceWorker?.register("sw.js").catch(() => {}); } catch { /* embedded pages may not have one */ }
}
