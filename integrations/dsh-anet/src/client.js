// Browser half: ANet node manager (Settings card + sidebar launcher).
// The official client only exposes a fixed settings allowlist, so the UI talks
// to the plugin's loopback API at 127.0.0.1:9460.
window.__ModuleLoader__.load({
  id: "@sleep2agi/dsh-anet",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require("react");
    const h = React.createElement;
    const ENDPOINT = "http://127.0.0.1:9460";

    const NS = "anet";
    const zh = {
      title: "ANet", subtitle: "把项目/会话变成 Agent Network 节点",
      steps: "① 登录人类账号　② 创建节点　③ 在 hub 里给节点派任务",
      nodes: "节点", connected: "已连接", noNodes: "还没有节点，先创建一个。",
      name: "节点名称", nameHint: "hub 上显示的 alias", project: "项目目录", projectHint: "任务在这个项目下运行",
      sessionPick: "Session", newSession: "新建会话", sessionHint: "可换成已有会话，或为节点新建一个",
      loginTitle: "登录人类账号", loginHint: "用 hub 账号登录，创建节点时自动签发 token；登录状态会保存在本机",
      hub: "Hub 地址", username: "用户名", password: "密码", login: "登录", loggingIn: "登录中…", logout: "退出登录",
      loggedIn: "已登录", createTitle: "创建节点", createHint: "节点 token 会由当前账号自动创建",
      forkFrom: "Fork 自", noFork: "不 fork（新会话）", forkHint: "从已有节点复制会话上下文；新节点需要新的名称",
      create: "创建节点", creating: "创建中…", created: "节点已创建，连接状态见上方列表",
      delete: "删除", confirmDelete: "删除这个节点？", switchSession: "切换会话", switched: "已切换会话",
      switchProject: "切换项目", switchProjectHint: "切换项目会为该节点新建 session", projectSwitched: "已切换项目",
      loading: "正在加载…", offline: "本地服务不可用（127.0.0.1:9460）", failed: "操作失败",
      note: "配置保存在 ~/.anet/dsh/nodes.json（0600）",
      running: "已连接", starting: "连接中", stopped: "未连接", error: "连接失败", degraded: "连接受限",
      heartbeat: "心跳失败", stream: "消息流中断", retrying: "正在重试", startup: "节点启动失败",
      network: "Network", projectLabel: "项目", noNetwork: "默认网络", unnamedSession: "未命名会话",
    };
    const en = {
      title: "ANet", subtitle: "Turn a project/session into an Agent Network node",
      steps: "① Log in　② Create a node　③ Dispatch tasks from the hub",
      nodes: "Nodes", connected: "connected", noNodes: "No nodes yet. Create one below.",
      name: "Node name", nameHint: "Alias shown on the hub", project: "Project directory", projectHint: "Tasks run in this project",
      sessionPick: "Session", newSession: "New session", sessionHint: "Use an existing session, or create one for this node",
      loginTitle: "Human account login", loginHint: "Log in with a hub account; node tokens are minted for you. The session is remembered on this machine.",
      hub: "Hub URL", username: "Username", password: "Password", login: "Log in", loggingIn: "Logging in…", logout: "Log out",
      loggedIn: "Logged in", createTitle: "Create node", createHint: "The node token is minted with the current account",
      forkFrom: "Fork from", noFork: "No fork (new session)", forkHint: "Copy the source node's session context; the new node still needs its own name",
      create: "Create node", creating: "Creating…", created: "Node created. Check its connection in the list above.",
      delete: "Delete", confirmDelete: "Delete this node?", switchSession: "Switch session", switched: "Session switched",
      switchProject: "Switch project", switchProjectHint: "Switching project creates a new session for this node", projectSwitched: "Project switched",
      loading: "Loading…", offline: "Local service unavailable (127.0.0.1:9460)", failed: "Failed",
      note: "Stored in ~/.anet/dsh/nodes.json (0600)",
      running: "Connected", starting: "Connecting", stopped: "Disconnected", error: "Connection failed", degraded: "Degraded",
      heartbeat: "Heartbeat failed", stream: "Event stream interrupted", retrying: "Retrying", startup: "Node startup failed",
      network: "Network", projectLabel: "Project", noNetwork: "default network", unnamedSession: "Untitled session",
    };

    const T = {
      text: "var(--dsw-alias-label-primary)", sub: "var(--dsw-alias-label-secondary)", muted: "var(--dsw-alias-label-tertiary)",
      border: "var(--dsw-alias-border-l2)", borderStrong: "var(--dsw-alias-border-l1)",
      bg: "var(--dsw-alias-bg-layer-1)", card: "var(--dsw-alias-bg-layer-2)", field: "var(--dsw-alias-bg-layer-3)",
      brand: "var(--dsw-alias-label-primary)", onBrand: "var(--dsw-alias-bg-layer-1)",
      warn: "var(--dsw-alias-state-warning-primary, #b87315)", err: "var(--dsw-alias-label-error)", success: "var(--dsw-alias-state-success-primary, #2e7d32)",
    };
    const inputStyle = {
      width: "100%", boxSizing: "border-box", height: 36, padding: "0 12px", borderRadius: 9,
      border: `1px solid ${T.border}`, background: T.field, color: T.text, font: "inherit", fontSize: 13, outline: "none",
    };
    const labelStyle = { fontSize: 12, fontWeight: 600, color: T.sub, marginBottom: 6, display: "block" };
    const hintStyle = { margin: "5px 0 0", fontSize: 11.5, color: T.muted, lineHeight: 1.5 };
    const primaryButton = (disabled) => ({
      height: 34, padding: "0 16px", borderRadius: 9, border: "none", font: "inherit", fontSize: 13, fontWeight: 600,
      cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.5 : 1, background: T.brand, color: T.onBrand,
    });
    const ghostButton = (disabled) => ({
      height: 30, padding: "0 10px", borderRadius: 8, border: `1px solid ${T.border}`, background: "transparent",
      color: T.sub, font: "inherit", fontSize: 12, cursor: disabled ? "default" : "pointer",
    });
    const cardStyle = { border: `1px solid ${T.border}`, borderRadius: 12, background: T.card, padding: "14px 16px" };
    const sectionTitle = { fontSize: 13, fontWeight: 700, color: T.text };
    const sectionHint = { margin: "4px 0 12px", fontSize: 12, color: T.muted, lineHeight: 1.5 };
    const grid2 = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 };

    function baseName(path) {
      if (!path) return "";
      const parts = String(path).split("/").filter(Boolean);
      return parts.length ? parts[parts.length - 1] : path;
    }
    function sessionWhen(ms) {
      if (!ms) return "";
      const date = new Date(ms);
      const pad = (value) => String(value).padStart(2, "0");
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    function sessionLabel(t, session) {
      const title = session.title || t("unnamedSession");
      return `${title} · ${sessionWhen(session.createdAt)} · ${baseName(session.cwd)}`;
    }

    function AnetMark(props) {
      const size = props.size ?? 20;
      return h("svg", { width: size, height: size, viewBox: "0 0 64 64", "aria-hidden": "true", style: { display: "block", flex: "none" } },
        h("rect", { width: 64, height: 64, rx: 14, fill: "#0f172a" }),
        h("circle", { cx: 20, cy: 22, r: 6, fill: "#38bdf8" }),
        h("circle", { cx: 44, cy: 22, r: 6, fill: "#a78bfa" }),
        h("circle", { cx: 32, cy: 44, r: 6, fill: "#f472b6" }),
        h("path", { d: "M20 22 L32 44 L44 22 Z", stroke: "#e2e8f0", strokeWidth: 2, fill: "none" }),
      );
    }

    function Field(props) {
      return h("div", { style: props.style ?? null },
        h("label", { style: labelStyle, htmlFor: props.id }, props.label),
        h("input", {
          id: props.id, style: inputStyle, type: props.type ?? "text", value: props.value, disabled: props.disabled,
          placeholder: props.placeholder, onChange: (event) => props.onChange(event.target.value),
        }),
        props.hint ? h("p", { style: hintStyle }, props.hint) : null,
      );
    }

    function StatusPill(props) {
      const { status, t } = props;
      const map = { running: [t("running"), T.success], starting: [t("starting"), T.muted], degraded: [t("degraded"), T.warn], error: [t("error"), T.err] };
      const [label, color] = map[status] ?? [t("stopped"), T.muted];
      return h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color } },
        h("span", { style: { width: 7, height: 7, borderRadius: 99, background: color, display: "inline-block" } }), label);
    }

    function Meta(props) {
      return h("div", { style: { minWidth: 0 } },
        h("div", { style: { fontSize: 10.5, textTransform: "uppercase", letterSpacing: 0.4, color: T.muted } }, props.label),
        h("div", { style: { fontSize: 12, color: T.sub, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, props.value),
      );
    }

    function sessionsUnder(sessions, projectDir, currentId) {
      return (sessions ?? []).filter((session) => session.id === currentId || session.cwd === projectDir);
    }

    function NodeRow(props) {
      const { node, t, onDelete, sessions, onSwitch, projects, onSwitchProject } = props;
      const nodeSessions = sessionsUnder(sessions, node.projectDir, node.sessionId);
      return h("div", { style: { ...cardStyle, padding: "14px 16px", marginBottom: 10 } },
        h("div", { style: { display: "flex", alignItems: "center", gap: 10 } },
          h("div", { style: { fontSize: 14, fontWeight: 650, color: T.text, flex: 1, minWidth: 0, overflowWrap: "anywhere" } }, node.name),
          h(StatusPill, { status: node.status, t }),
          h("button", { type: "button", style: ghostButton(false), onClick: () => onDelete(node) }, t("delete")),
        ),
        h("div", { style: { display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: 12, marginTop: 10 } },
          h(Meta, { label: "Hub", value: node.hub }),
          h(Meta, { label: "NETWORK", value: node.networkId || t("noNetwork") }),
        ),
        h("div", { style: { display: "flex", alignItems: "center", gap: 8, marginTop: 10, paddingTop: 10, borderTop: `1px solid ${T.border}` } },
          h("span", { style: { fontSize: 11.5, color: T.muted, flex: "none", width: 44 } }, t("projectLabel")),
          h("select", {
            value: node.projectDir,
            onChange: (event) => onSwitchProject(node, event.target.value),
            style: { ...inputStyle, height: 30, padding: "0 8px", fontSize: 12, flex: 1, minWidth: 0 },
          },
            (projects ?? []).some((project) => project.path === node.projectDir) ? null : h("option", { value: node.projectDir }, node.projectDir),
            (projects ?? []).map((project) => h("option", { key: project.path, value: project.path }, `${project.label} — ${project.path}`)),
          ),
        ),
        h("div", { style: { display: "flex", alignItems: "center", gap: 8, marginTop: 8 } },
          h("span", { style: { fontSize: 11.5, color: T.muted, flex: "none", width: 44 } }, t("sessionPick")),
          h("select", {
            value: node.sessionId,
            disabled: nodeSessions.length === 0,
            onChange: (event) => onSwitch(node, event.target.value),
            style: { ...inputStyle, height: 30, padding: "0 8px", fontSize: 12, flex: 1, minWidth: 0 },
          },
            nodeSessions.some((session) => session.id === node.sessionId) ? null : h("option", { value: node.sessionId }, node.sessionId),
            nodeSessions.map((session) => h("option", { key: session.id, value: session.id, title: session.id },
              sessionLabel(t, session))),
          ),
        ),
        node.lastError ? h("div", { role: "status", style: { fontSize: 12, color: T.sub, marginTop: 6, overflowWrap: "anywhere" } },
          node.lastError === "Node startup failed" ? t("startup") :
            node.lastError.replace("report_status failed", t("heartbeat")).replace(/SSE (failed|stream ended)/, t("stream")) + " · " + t("retrying")) : null,
      );
    }

    function createOpenStore() {
      let open = false;
      const listeners = new Set();
      const emit = () => { for (const listener of listeners) listener(); };
      return {
        get: () => open,
        set: (value) => { if (open === value) return; open = value; emit(); },
        subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
      };
    }
    const openStore = createOpenStore();

    function AnetSidebarAction(props) {
      const open = React.useSyncExternalStore(openStore.subscribe, openStore.get, openStore.get);
      const t = props.t;
      return h(React.Fragment, null,
        h("button", {
          type: "button", title: t("title"), "aria-label": t("title"), onClick: () => openStore.set(!open),
          style: {
            width: props.wide ? "100%" : 32, height: 32, display: "flex", alignItems: "center", justifyContent: "center",
            gap: 7, padding: props.wide ? "0 10px" : 0, marginBottom: 4,
            border: `1px solid ${T.border}`, borderRadius: 8,
            background: open ? T.card : "transparent", color: T.sub, font: "inherit",
            fontSize: props.wide ? 13 : 11, fontWeight: 600, cursor: "pointer",
          },
        },
          h(AnetMark, { size: 18 }),
          props.wide ? "ANet" : null,
        ),
        open ? h(AnetOverlay, { t, onClose: () => openStore.set(false) }) : null,
      );
    }

    function AnetOverlay(props) {
      const t = props.t;
      return h("div", {
        style: {
          position: "fixed", inset: 0, zIndex: 10000, background: "rgba(15,18,24,0.5)", backdropFilter: "blur(3px)",
          display: "flex", alignItems: "center", justifyContent: "center", padding: 24,
        },
        onMouseDown: (event) => { if (event.target === event.currentTarget) props.onClose(); },
      },
        h("div", {
          style: {
            width: "min(880px, 94vw)", maxHeight: "86vh", display: "flex", flexDirection: "column", overflow: "hidden",
            background: T.bg, borderRadius: 16, border: `1px solid ${T.border}`,
            boxShadow: "0 24px 70px rgba(0,0,0,0.4)",
          },
        },
          h("div", { style: { display: "flex", alignItems: "center", gap: 12, padding: "18px 20px", borderBottom: `1px solid ${T.border}` } },
            h(AnetMark, { size: 34 }),
            h("div", { style: { flex: 1, minWidth: 0 } },
              h("div", { style: { fontSize: 16, fontWeight: 700, color: T.text } }, t("title")),
              h("div", { style: { fontSize: 12, color: T.muted, marginTop: 2 } }, t("subtitle")),
            ),
            h("button", {
              type: "button", "aria-label": "Close", onClick: props.onClose,
              style: { border: "none", background: "transparent", color: T.muted, font: "inherit", fontSize: 22, lineHeight: 1, cursor: "pointer", padding: 4 },
            }, "×"),
          ),
          h("div", { style: { overflow: "auto", padding: 20 } }, h(AnetCard, { t })),
        ),
      );
    }

    function AnetCard(props) {
      const t = props.t;
      const [state, setState] = React.useState({ status: "loading", nodes: [] });
      const [session, setSession] = React.useState(null);
      const [loginDraft, setLoginDraft] = React.useState({ hub: "", username: "", password: "" });
      const [draft, setDraft] = React.useState({ name: "", projectDir: "", networkId: "" });
      const [projects, setProjects] = React.useState([]);
      const [sessions, setSessions] = React.useState([]);
      const [sessionChoice, setSessionChoice] = React.useState("__new__");
      const [forkFrom, setForkFrom] = React.useState("");
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      const [failed, setFailed] = React.useState(false);

      // Poll only the local snapshot while this card is visible. An explicit
      // refresh after editing a node supersedes any older read.
      const activeRead = React.useRef(null);
      const initialized = React.useRef(false);
      const refresh = React.useCallback(async (background = false) => {
        if (background && (document.hidden || activeRead.current)) return;
        activeRead.current?.abort();
        const read = new AbortController();
        activeRead.current = read;
        const timeout = setTimeout(() => read.abort(), 8000);
        try {
          const res = await fetch(`${ENDPOINT}/nodes`, { cache: "no-store", signal: read.signal });
          const body = await res.json();
          if (activeRead.current !== read) return;
          if (!res.ok || !body.ok) throw new Error("node list unavailable");
          setState({ status: "ready", nodes: body.nodes ?? [] });
          if (!initialized.current) {
            initialized.current = true;
            setLoginDraft(current => ({ ...current, hub: current.hub || body.defaults?.hub || "" }));
            setDraft(current => ({ ...current, projectDir: current.projectDir || body.defaults?.projectDir || "" }));
          }
        } catch {
          if (activeRead.current === read) setState({ status: "error", nodes: [] });
        } finally {
          clearTimeout(timeout);
          if (activeRead.current === read) activeRead.current = null;
        }
      }, []);

      React.useEffect(() => {
        const poll = () => void refresh(true);
        poll();
        const timer = setInterval(poll, 5000);
        document.addEventListener("visibilitychange", poll);
        return () => {
          clearInterval(timer);
          document.removeEventListener("visibilitychange", poll);
          activeRead.current?.abort();
          activeRead.current = null;
        };
      }, [refresh]);
      React.useEffect(() => {
        fetch(`${ENDPOINT}/account`, { cache: "no-store" })
          .then((res) => res.json())
          .then((body) => {
            if (body?.loggedIn) setSession({ hub: body.hub, username: body.username, networkId: body.networkId ?? "" });
          })
          .catch(() => {});
      }, []);
      React.useEffect(() => {
        fetch(`${ENDPOINT}/sessions`, { cache: "no-store" })
          .then((res) => res.json())
          .then((body) => { if (body?.ok !== false) setSessions(body.sessions ?? []); })
          .catch(() => {});
        fetch(`${ENDPOINT}/projects`, { cache: "no-store" })
          .then((res) => res.json())
          .then((body) => {
            if (body?.ok === false) throw new Error(body.error ?? "projects");
            setProjects(body.projects ?? []);
            setDraft((current) => ({ ...current, projectDir: current.projectDir || body.defaultProject || "" }));
          })
          .catch(() => {});
      }, []);

      const createSessions = sessionsUnder(sessions, draft.projectDir, sessionChoice === "__new__" ? null : sessionChoice);
      React.useEffect(() => {
        if (sessionChoice !== "__new__" && !sessions.some((item) => item.id === sessionChoice && item.cwd === draft.projectDir)) {
          setSessionChoice("__new__");
          setForkFrom("");
        }
      }, [draft.projectDir, sessions]);

      const chooseFork = (id) => {
        setForkFrom(id);
        setSessionChoice("__new__");
        const source = state.nodes.find((node) => node.id === id);
        if (source) {
          setDraft((current) => ({ ...current, projectDir: source.projectDir, networkId: source.networkId || current.networkId }));
          setLoginDraft((current) => ({ ...current, hub: source.hub || current.hub }));
        }
      };

      const editLogin = (key) => (value) => setLoginDraft((current) => ({ ...current, [key]: value }));
      const editDraft = (key) => (value) => setDraft((current) => ({ ...current, [key]: value }));

      const onLogin = async () => {
        setBusy(true); setMessage(null); setFailed(false);
        try {
          const res = await fetch(`${ENDPOINT}/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(loginDraft) });
          const body = await res.json();
          if (!res.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${res.status}`);
          setSession({ hub: body.hub ?? loginDraft.hub, username: body.username ?? loginDraft.username, networkId: body.networkId ?? "" });
          setLoginDraft((current) => ({ ...current, password: "" }));
          setDraft((current) => ({ ...current, networkId: body.networkId ?? "" }));
          setMessage(`${t("loggedIn")}: ${body.username ?? loginDraft.username}`);
        } catch (error) {
          setFailed(true); setMessage(`${t("failed")}: ${error?.message ?? error}`);
        } finally { setBusy(false); }
      };

      const onCreate = async () => {
        if (!session) { setFailed(true); setMessage(t("loginTitle")); return; }
        setBusy(true); setMessage(null); setFailed(false);
        try {
          const res = await fetch(`${ENDPOINT}/nodes`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: draft.name, projectDir: draft.projectDir,
              hub: session.hub, networkId: draft.networkId || session.networkId,
              ...(sessionChoice === "__new__" ? {} : { sessionId: sessionChoice }),
              ...(forkFrom ? { forkFrom } : {}),
            }),
          });
          const body = await res.json();
          if (!res.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${res.status}`);
          setMessage(t("created"));
          setDraft((current) => ({ ...current, name: "" }));
          setSessionChoice("__new__");
          setForkFrom("");
          await refresh();
        } catch (error) {
          setFailed(true); setMessage(`${t("failed")}: ${error?.message ?? error}`);
        } finally { setBusy(false); }
      };

      const onDelete = async (node) => {
        if (!window.confirm(t("confirmDelete"))) return;
        try {
          const res = await fetch(`${ENDPOINT}/nodes/${encodeURIComponent(node.id)}`, { method: "DELETE" });
          const body = await res.json();
          if (!res.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${res.status}`);
          await refresh();
        } catch (error) {
          setFailed(true); setMessage(`${t("failed")}: ${error?.message ?? error}`);
        }
      };

      const onSwitchProject = async (node, projectDir) => {
        if (!projectDir || projectDir === node.projectDir) return;
        if (!window.confirm(`${t("switchProjectHint")}?`)) return;
        try {
          const res = await fetch(`${ENDPOINT}/nodes/${encodeURIComponent(node.id)}`, {
            method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectDir }),
          });
          const body = await res.json();
          if (!res.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${res.status}`);
          setMessage(t("projectSwitched"));
          await refresh();
        } catch (error) {
          setFailed(true); setMessage(`${t("failed")}: ${error?.message ?? error}`);
        }
      };

      const onSwitch = async (node, sessionId) => {
        if (!sessionId || sessionId === node.sessionId) return;
        if (!window.confirm(t("confirmDelete").replace(/.*/, t("switchSession") + "?"))) return;
        try {
          const res = await fetch(`${ENDPOINT}/nodes/${encodeURIComponent(node.id)}`, {
            method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId }),
          });
          const body = await res.json();
          if (!res.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${res.status}`);
          setMessage(t("switched"));
          await refresh();
        } catch (error) {
          setFailed(true); setMessage(`${t("failed")}: ${error?.message ?? error}`);
        }
      };

      if (state.status === "loading") {
        return h("div", { style: { padding: 28, color: T.muted, fontSize: 13, textAlign: "center" } }, t("loading"));
      }

      const online = state.nodes.filter((node) => node.status === "running").length;
      const messageLine = message
        ? h("span", { style: { fontSize: 12, color: failed ? T.err : T.muted } }, message)
        : null;
      const customProject = !projects.some((project) => project.path === draft.projectDir);

      return h("div", { style: { display: "flex", flexDirection: "column", gap: 14 } },
        h("div", { style: { display: "flex", alignItems: "center", gap: 8, padding: "9px 12px", borderRadius: 10, background: T.card, border: `1px solid ${T.border}`, fontSize: 12, color: T.sub } },
          h("span", { style: { flex: 1 } }, t("steps")),
          state.status === "ready" ? h("span", { style: { color: T.muted, flex: "none" } }, `${online}/${state.nodes.length} ${t("connected")}`) : null,
        ),

        h("div", { style: { ...cardStyle } },
          h("div", { style: sectionTitle }, `${t("nodes")} (${state.nodes.length})`),
          state.status === "error"
            ? h("p", { role: "status", style: { fontSize: 12, color: T.err, marginTop: 10 } }, t("offline") + " · " + t("retrying"))
            : state.nodes.length === 0
            ? h("p", { style: { fontSize: 12, color: T.muted, margin: "10px 0 2px" } }, t("noNodes"))
            : h("div", { style: { marginTop: 12 } }, state.nodes.map((node) =>
                h(NodeRow, { key: node.id, node, t, onDelete, sessions, onSwitch, projects, onSwitchProject }))),
        ),

        session
          ? h("div", { style: { ...cardStyle, display: "flex", alignItems: "center", gap: 10 } },
              h("span", { style: { width: 8, height: 8, borderRadius: 99, background: T.success, flex: "none" } }),
              h("div", { style: { flex: 1, minWidth: 0 } },
                h("div", { style: { fontSize: 12.5, color: T.text, fontWeight: 600 } }, `${t("loggedIn")}: ${session.username ?? ""}`),
                h("div", { style: { fontSize: 11.5, color: T.muted, marginTop: 2, overflowWrap: "anywhere" } },
                  `${session.hub}${session.networkId ? ` · ${session.networkId}` : ""}`),
              ),
              h("button", {
                type: "button", style: { ...ghostButton(false), border: "none" },
                onClick: async () => { try { await fetch(`${ENDPOINT}/logout`, { method: "POST" }); } catch {} setSession(null); },
              }, t("logout")),
            )
          : h("div", { style: cardStyle },
              h("div", { style: sectionTitle }, t("loginTitle")),
              h("p", { style: sectionHint }, t("loginHint")),
              h(Field, { id: "anet-login-hub", label: t("hub"), value: loginDraft.hub, disabled: busy, onChange: editLogin("hub") }),
              h("div", { style: { ...grid2, marginTop: 12 } },
                h(Field, { id: "anet-login-user", label: t("username"), value: loginDraft.username, disabled: busy, onChange: editLogin("username") }),
                h(Field, { id: "anet-login-pass", label: t("password"), type: "password", value: loginDraft.password, disabled: busy, onChange: editLogin("password") }),
              ),
              h("div", { style: { display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 12, paddingTop: 12 } },
                messageLine,
                h("button", { type: "button", disabled: busy, style: primaryButton(busy), onClick: onLogin }, busy ? t("loggingIn") : t("login")),
              ),
            ),

        session
          ? h("div", { style: cardStyle },
              h("div", { style: sectionTitle }, t("createTitle")),
              h("p", { style: sectionHint }, t("createHint")),
              h("div", { style: { marginBottom: 12 } },
                h("label", { style: labelStyle, htmlFor: "anet-fork" }, t("forkFrom")),
                h("select", {
                  id: "anet-fork", style: { ...inputStyle, appearance: "auto" }, value: forkFrom, disabled: busy,
                  onChange: (event) => chooseFork(event.target.value),
                },
                  h("option", { value: "" }, t("noFork")),
                  state.nodes.map((node) => h("option", { key: node.id, value: node.id }, `${node.name} — ${node.projectDir}`)),
                ),
                h("p", { style: hintStyle }, t("forkHint")),
              ),
              h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } },
                h(Field, { id: "anet-name", label: t("name"), hint: t("nameHint"), value: draft.name, disabled: busy, onChange: editDraft("name") }),
                h("div", null,
                  h("label", { style: labelStyle, htmlFor: "anet-session" }, t("sessionPick")),
                  h("select", {
                    id: "anet-session", style: { ...inputStyle, appearance: "auto" }, value: sessionChoice, disabled: busy,
                    onChange: (event) => setSessionChoice(event.target.value),
                  },
                    h("option", { value: "__new__" }, t("newSession")),
                    createSessions.map((item) => h("option", { key: item.id, value: item.id, title: item.id }, sessionLabel(t, item))),
                  ),
                  h("p", { style: hintStyle }, t("sessionHint")),
                ),
              ),
              h("div", { style: { marginTop: 12 } },
                h("label", { style: labelStyle, htmlFor: "anet-project" }, t("project")),
                projects.length > 0
                  ? h("select", {
                      id: "anet-project", style: { ...inputStyle, appearance: "auto" },
                      value: customProject ? "__custom__" : draft.projectDir, disabled: busy || Boolean(forkFrom),
                      onChange: (event) => editDraft("projectDir")(event.target.value === "__custom__" ? "" : event.target.value),
                    },
                      projects.map((project) => h("option", { key: project.path, value: project.path }, `${project.label} — ${project.path}`)),
                      h("option", { value: "__custom__" }, t("project") + " (custom)"),
                    )
                  : null,
                (projects.length === 0 || customProject)
                  ? h("input", {
                      id: "anet-project-path", style: { ...inputStyle, marginTop: projects.length > 0 ? 8 : 0 },
                      value: draft.projectDir, disabled: busy || Boolean(forkFrom), placeholder: "/path/to/project",
                      onChange: (event) => editDraft("projectDir")(event.target.value),
                    })
                  : null,
                session.networkId ? null : h("div", { style: { marginTop: 12 } },
                  h(Field, { id: "anet-network", label: t("network"), value: draft.networkId, disabled: busy, onChange: editDraft("networkId") })),
                h("p", { style: hintStyle }, t("projectHint")),
              ),
              h("div", { style: { display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 12, paddingTop: 14 } },
                messageLine,
                h("button", { type: "button", disabled: busy, style: primaryButton(busy), onClick: onCreate }, busy ? t("creating") : t("create")),
              ),
            )
          : null,

        h("div", { style: { fontSize: 11, color: T.muted, textAlign: "center" } }, t("note")),
      );
    }

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), "anet: dictionaries");
      const t = ctx.locale.bind(NS);
      ctx.slots.inject("settings.plugin.item", () => ctx.slots.register({
        name: "settings.plugin.item", id: "anet", order: 30, locale: NS, inject: () => ({ t }),
      }, AnetCard));
      ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({
        name: "sidebar.footer.action", id: "anet", order: 10, locale: NS, inject: () => ({ t }),
      }, AnetSidebarAction));
    }

    exports.apply = apply;
    exports.inject = ["slots", "locale"];
    return module.exports;
  },
});
