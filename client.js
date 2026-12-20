window.__ModuleLoader__.load({
	id: "dsh-mc-server-ops",
	factory: (require) => {
		const react = require("react")
		const h = react.createElement
		const PACKAGE_NAME = "dsh-mc-server-ops"
		const ENDPOINT = "/mc-ops/config"
		const UPDATE_ENDPOINT = "/mc-ops/update"

		const box = { display: "flex", flexDirection: "column", gap: 10 }
		const row = { display: "flex", flexDirection: "column", gap: 4 }
		const labelStyle = { fontSize: 12, fontWeight: 600, opacity: 0.85 }
		const hintStyle = { fontSize: 11, opacity: 0.6, lineHeight: 1.5 }
		const inputStyle = {
			width: "100%",
			boxSizing: "border-box",
			padding: "6px 8px",
			borderRadius: 6,
			border: "1px solid rgba(127,127,127,0.35)",
			background: "transparent",
			color: "inherit",
			font: "inherit",
			fontSize: 13,
		}
		const textareaStyle = Object.assign({}, inputStyle, { minHeight: 120, fontFamily: "inherit", resize: "vertical" })
		const groupStyle = { border: "1px solid rgba(127,127,127,0.22)", borderRadius: 8, padding: "12px 14px", display: "flex", flexDirection: "column", gap: 12 }
		const titleStyle = { fontSize: 13, fontWeight: 700, marginBottom: 2 }
		const buttonStyle = { padding: "6px 14px", borderRadius: 6, border: "1px solid rgba(127,127,127,0.35)", background: "rgba(127,127,127,0.12)", color: "inherit", cursor: "pointer", fontSize: 13 }
		const primaryButtonStyle = { background: "rgba(60,140,255,0.18)", borderColor: "rgba(60,140,255,0.55)", fontWeight: 600 }
		const statusStyle = { fontSize: 12, opacity: 0.75 }

		function Field({ label, hint, children }) {
			return h("label", { style: row }, h("span", { style: labelStyle }, label), children, hint ? h("span", { style: hintStyle }, hint) : null)
		}

		function TextInput({ value, onChange, placeholder }) {
			return h("input", { style: inputStyle, value: value == null ? "" : String(value), placeholder: placeholder || "", onChange: (e) => onChange(e.target.value) })
		}

		function NumberInput({ value, onChange, min, max, step }) {
			return h("input", {
				style: inputStyle, type: "number", value: value == null ? "" : String(value),
				min, max, step: step == null ? 1 : step,
				onChange: (e) => onChange(e.target.value === "" ? "" : Number(e.target.value)),
			})
		}

		function Toggle({ value, onChange, label }) {
			return h("label", { style: { display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" } },
				h("input", { type: "checkbox", checked: !!value, onChange: (e) => onChange(e.target.checked) }),
				label)
		}

		function secs(ms) {
			const n = Number(ms)
			return Number.isFinite(n) && n >= 0 ? (n / 1000).toFixed(1) + "s" : "—"
		}

		// 把桥上报的「当前合并窗口」翻译成一句人话，设置页顶部显示
		function describeCoalesce(c) {
			if (!c) return ""
			if (c.mode === "fixed") {
				return "合并窗口：固定 " + secs(c.waitMs != null ? c.waitMs : c.fixedMs)
			}
			const parts = ["合并窗口：" + (c.waitMs != null ? secs(c.waitMs) : "待定")]
			if (c.score != null) parts.push("活跃度 " + Math.round(c.score * 100) + "%")
			if (c.gapMs != null) parts.push("最近间隔 " + secs(c.gapMs))
			parts.push("在线 " + (c.players || 0) + " 人")
			return parts.join(" · ")
		}

		function validateGroupPollForm(g) {
			if (!g || typeof g !== "object") return "群投票配置读取失败，请点「重新读取」。"
			const int = (value, label, min, max) => {
				if (!Number.isInteger(value) || value < min || value > max) return label + "要是 " + min + "–" + max + " 的整数。"
				return ""
			}
			const checks = [
				[g.defaultDurationMinutes, "默认有效期", 1, 43200, "分钟"],
				[g.minDurationSeconds, "最短有效期", 5, 86400, "秒"],
				[g.maxDurationDays, "最长有效期", 1, 30, "天"],
				[g.maxOptions, "最多选项数", 2, 12, "项"],
				[g.optionMaxChars, "选项最大字数", 10, 80, "字"],
				[g.maxSelectable, "多选最多可选", 1, 12, "项"],
				[g.maxActivePerGroup, "同群最多同时进行", 1, 20, "个"],
				[g.maxCreatePerMemberPerDay, "每人每日最多发起", 1, 1000, "次"],
				[g.descriptionMaxChars, "说明最大字数", 20, 1000, "字"],
				[g.historyMaxPerGroup, "每群历史保留条数", 10, 1000, "个"],
				[g.historyRetentionDays, "历史保留天数", 1, 3650, "天"],
				[g.confirmTimeoutSeconds, "预览确认有效时间", 30, 3600, "秒"],
				[g.maxSendPerMinute, "每分钟终局公告上限", 1, 20, "条"],
				[g.maxSendPerDay, "每天终局公告上限", 1, 1000, "条"],
			]
			for (const [value, label, min, max, unit] of checks) {
				const error = int(value, label, min, max)
				if (error) return error + "（单位：" + unit + "）"
			}
			if (g.maxSelectable > g.maxOptions) return "多选最多可选不能超过最多选项数（当前 " + g.maxOptions + " 项）。"
			if (g.defaultDurationMinutes > g.maxDurationDays * 24 * 60) return "默认有效期不能超过最长有效期（当前 " + g.maxDurationDays + " 天）。"
			if (g.defaultDurationMinutes * 60 < g.minDurationSeconds) return "默认有效期不能短于最短有效期（当前 " + g.minDurationSeconds + " 秒）。"
			return ""
		}

		function ConfigPanel() {
			const [status, setStatus] = react.useState({ loading: true, error: "", saved: "", saving: false })
			const [form, setForm] = react.useState(null)
			const [owners, setOwners] = react.useState([])
			const [bridgeState, setBridgeState] = react.useState(null)
			const [newOwner, setNewOwner] = react.useState("")
			const [upd, setUpd] = react.useState({ checking: true, info: null, busy: false, msg: "", progress: 0, phase: "", updateOk: false })
			const [whitelistState, setWhitelistState] = react.useState(null)

			react.useEffect(() => {
				void load()
				// 只刷运行状态（在线人数、当前合并窗口），不动正在编辑的表单
				const timer = setInterval(() => { void refreshState() }, 10000)
				return () => clearInterval(timer)
			}, [])

			react.useEffect(() => { void checkUpdate(false) }, [])

			// 强制开启的更新检查：面板一打开就问一次 npm（失败再问 GitHub）
			async function checkUpdate(manual) {
				setUpd((prev) => Object.assign({}, prev, { checking: true, progress: 0, phase: "", updateOk: false, msg: manual ? "" : prev.msg }))
				try {
					const res = await fetch(UPDATE_ENDPOINT, { cache: "no-store", headers: { "x-mc-ops-client": "1" } })
					const data = await res.json()
					if (!res.ok) throw new Error(data.error || ("HTTP " + res.status))
					setUpd({
						checking: false,
						info: data,
						busy: false,
						progress: 0,
						phase: "",
						updateOk: false,
						msg: manual
							? (data.hasUpdate
								? "发现新版本 v" + data.latest + "（当前 " + data.current + "）"
								: "已经是最新版本（" + data.current + "）")
							: "",
					})
				} catch (err) {
					setUpd({ checking: false, info: null, busy: false, progress: 0, phase: "", updateOk: false, msg: "检查更新失败：" + String(err && err.message ? err.message : err) })
				}
			}

			async function doUpdate() {
				const info = upd.info
				if (!info || !info.latest) return
				const jobId = (typeof crypto !== "undefined" && crypto.randomUUID)
					? crypto.randomUUID()
					: ("upd-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10))
				let stopped = false
				let pollTimer = null
				const pollProgress = async () => {
					if (stopped) return
					try {
						const res = await fetch(UPDATE_ENDPOINT + "?job=" + encodeURIComponent(jobId), {
							cache: "no-store",
							headers: { "x-mc-ops-client": "1" },
						})
						if (res.ok) {
							const data = await res.json()
							if (!stopped && data && data.found && !data.done) {
								setUpd((prev) => {
									if (!prev.busy) return prev
									const nextPct = Number.isFinite(Number(data.percent)) ? Number(data.percent) : prev.progress
									return Object.assign({}, prev, {
										progress: Math.max(prev.progress || 0, Math.min(100, nextPct)),
										phase: String(data.message || prev.phase || ("正在更新到 v" + info.latest + "…")),
									})
								})
							}
						}
					} catch (err) { /* 进度轮询失败不打断正在进行的更新 */ }
					if (!stopped) pollTimer = setTimeout(() => { void pollProgress() }, 400)
				}
				setUpd((prev) => Object.assign({}, prev, { busy: true, msg: "", progress: 3, phase: "准备更新到 v" + info.latest + "…", updateOk: false }))
				pollTimer = setTimeout(() => { void pollProgress() }, 250)
				try {
					const res = await fetch(UPDATE_ENDPOINT, {
						method: "POST",
						headers: { "content-type": "application/json", "x-mc-ops-client": "1" },
						body: JSON.stringify({ version: info.latest, progressId: jobId }),
					})
					let data = {}
					try { data = await res.json() } catch (err) { data = {} }
					const ok = res.ok && data.ok !== false
					setUpd((prev) => Object.assign({}, prev, {
						busy: false,
						progress: 100,
						phase: ok ? "更新完成，重启 DSH 生效" : "更新失败",
						updateOk: ok,
						msg: data.text || (ok ? "已更新" : "更新失败，请手动更新。"),
					}))
				} catch (err) {
					setUpd((prev) => Object.assign({}, prev, { busy: false, progress: 100, phase: "更新失败", updateOk: false, msg: "下载失败，请手动更新。" }))
				} finally {
					stopped = true
					if (pollTimer) clearTimeout(pollTimer)
				}
			}

			async function refreshState() {
				try {
					const res = await fetch(ENDPOINT, { cache: "no-store", headers: { "x-mc-ops-client": "1" } })
					if (!res.ok) return
					const data = await res.json()
					if (data && data.bridgeState) setBridgeState(data.bridgeState)
					if (data && data.whitelistState) setWhitelistState(data.whitelistState)
				} catch (err) { /* 状态刷不出来不影响编辑 */ }
			}

			async function load() {
				try {
					const res = await fetch(ENDPOINT, { cache: "no-store", headers: { "x-mc-ops-client": "1" } })
					const data = await res.json()
					if (!res.ok) throw new Error(data.error || ("HTTP " + res.status))
					const v = data.value || {}
					setForm({
						server: { dir: (v.server || {}).dir || "", rconPort: (v.server || {}).rconPort ?? 25575, rconPassword: (v.server || {}).rconPassword || "" },
						persona: { enabled: (v.persona || {}).enabled !== false, name: (v.persona || {}).name || "", text: (v.persona || {}).text || "", scope: (v.persona || {}).scope || "qq" },
						ops: {
							allowPlayerWrite: (v.ops || {}).allowPlayerWrite !== false,
							grantHours: (v.ops || {}).grantHours ?? 12,
							riskApprovalSeconds: (v.ops || {}).riskApprovalSeconds ?? 30,
						},
						adapter: v.adapter === "panel" ? "panel" : "local",
						panel: {
							url: (v.panel || {}).url || "",
							serverId: (v.panel || {}).serverId || "",
							clientApiKey: (v.panel || {}).clientApiKey || "",
						},
						bridge: {
							enabled: (v.bridge || {}).enabled === true,
							mode: (v.bridge || {}).mode || "auto",
							groups: Array.isArray((v.bridge || {}).groups) ? (v.bridge || {}).groups.join(", ") : "",
							appId: (v.bridge || {}).appId || "",
							appSecret: (v.bridge || {}).appSecret || "",
							events: {
								join: ((v.bridge || {}).events || {}).join === true,
								leave: ((v.bridge || {}).events || {}).leave === true,
								death: ((v.bridge || {}).events || {}).death !== false,
							},
							coalesceMs: (v.bridge || {}).coalesceMs ?? 3000,
							coalesce: {
								mode: ((v.bridge || {}).coalesce || {}).mode === "fixed" ? "fixed" : "auto",
								minMs: ((v.bridge || {}).coalesce || {}).minMs ?? 1000,
								maxMs: ((v.bridge || {}).coalesce || {}).maxMs ?? 6000,
								sampleSize: ((v.bridge || {}).coalesce || {}).sampleSize ?? 3,
								quietMs: ((v.bridge || {}).coalesce || {}).quietMs ?? 20000,
								fullPlayers: ((v.bridge || {}).coalesce || {}).fullPlayers ?? 6,
								fastMs: ((v.bridge || {}).coalesce || {}).fastMs ?? 2000,
							},
							maxPerDay: (v.bridge || {}).maxPerDay ?? 900,
						},
						vote: {
							approveNeed: (v.vote || {}).approveNeed ?? 2,
							rejectNeed: (v.vote || {}).rejectNeed ?? 1,
							timeoutMinutes: (v.vote || {}).timeoutMinutes ?? 15,
							vetoEnabled: (v.vote || {}).vetoEnabled !== false,
							protectedPaths: Array.isArray((v.vote || {}).protectedPaths) && (v.vote || {}).protectedPaths.length
								? (v.vote || {}).protectedPaths.join(", ")
								: "world, ops/data, whitelist",
						},
						weather: {
							enabled: (v.weather || {}).enabled !== false,
							directThreshold: (v.weather || {}).directThreshold ?? 2,
							approveNeed: (v.weather || {}).approveNeed ?? 2,
							rejectNeed: (v.weather || {}).rejectNeed ?? 1,
							timeoutSeconds: (v.weather || {}).timeoutSeconds ?? 60,
							cooldownSeconds: (v.weather || {}).cooldownSeconds ?? 60,
						},
						exchange: {
							enabled: (v.exchange || {}).enabled === true,
							timeoutSeconds: (v.exchange || {}).timeoutSeconds ?? 20,
							maxPerMinute: (v.exchange || {}).maxPerMinute ?? 30,
							maxContextChars: (v.exchange || {}).maxContextChars ?? 20000,
						},
						time: {
							enabled: (v.time || {}).enabled === true,
							directThreshold: (v.time || {}).directThreshold ?? 2,
							approveNeed: (v.time || {}).approveNeed ?? 2,
							rejectNeed: (v.time || {}).rejectNeed ?? 1,
							timeoutSeconds: (v.time || {}).timeoutSeconds ?? 60,
							cooldownSeconds: (v.time || {}).cooldownSeconds ?? 60,
						},
						groupPoll: {
							enabled: (v.groupPoll || {}).enabled !== false,
							allowMemberCreate: (v.groupPoll || {}).allowMemberCreate !== false,
							defaultDurationMinutes: (v.groupPoll || {}).defaultDurationMinutes ?? 1440,
							minDurationSeconds: (v.groupPoll || {}).minDurationSeconds ?? 30,
							maxDurationDays: (v.groupPoll || {}).maxDurationDays ?? 7,
							maxOptions: (v.groupPoll || {}).maxOptions ?? 12,
							optionMaxChars: (v.groupPoll || {}).optionMaxChars ?? 40,
							maxSelectable: (v.groupPoll || {}).maxSelectable ?? 5,
							defaultAnonymous: (v.groupPoll || {}).defaultAnonymous !== false,
							maxActivePerGroup: (v.groupPoll || {}).maxActivePerGroup ?? 1,
							maxCreatePerMemberPerDay: (v.groupPoll || {}).maxCreatePerMemberPerDay ?? 5,
							descriptionMaxChars: (v.groupPoll || {}).descriptionMaxChars ?? 200,
							historyMaxPerGroup: (v.groupPoll || {}).historyMaxPerGroup ?? 100,
							historyRetentionDays: (v.groupPoll || {}).historyRetentionDays ?? 90,
							confirmTimeoutSeconds: (v.groupPoll || {}).confirmTimeoutSeconds ?? 300,
							maxSendPerMinute: (v.groupPoll || {}).maxSendPerMinute ?? 2,
							maxSendPerDay: (v.groupPoll || {}).maxSendPerDay ?? 100,
						},
						ai: {
							enabled: (v.ai || {}).enabled !== false,
							port: (v.ai || {}).port ?? 8765,
							timeoutSeconds: (v.ai || {}).timeoutSeconds ?? 60,
							playtimeGate: (v.ai || {}).playtimeGate !== false,
							minPlaytimeMinutes: (v.ai || {}).minPlaytimeMinutes ?? 60,
							trustedPlayers: Array.isArray((v.ai || {}).trustedPlayers) ? (v.ai || {}).trustedPlayers.join(', ') : '',
						},
						permissions: {
							voteEscalation: (v.permissions || {}).voteEscalation !== false,
							kubejsEdit: (v.permissions || {}).kubejsEdit !== false,
							configEdit: (v.permissions || {}).configEdit !== false,
							playerStart: (v.permissions || {}).playerStart !== false,
							playerRestart: (v.permissions || {}).playerRestart !== false,
							playerStop: (v.permissions || {}).playerStop === true,
							gamemodeSwitch: (v.permissions || {}).gamemodeSwitch !== false,
							say: (v.permissions || {}).say !== false,
							fileSend: (v.permissions || {}).fileSend !== false,
						},
					})
					setOwners(Array.isArray(data.owners) ? data.owners : [])
					setWhitelistState(data.whitelistState || null)
					setBridgeState(data.bridgeState || null)
					setStatus({ loading: false, error: "", saved: "", saving: false })
				} catch (err) {
					setStatus({ loading: false, error: String(err && err.message ? err.message : err), saved: "", saving: false })
				}
			}

			function patch(group, key, value) {
				setForm((prev) => (prev ? Object.assign({}, prev, { [group]: Object.assign({}, prev[group], { [key]: value }) }) : prev))
			}

			// 顶层字段（adapter 这种不是对象的）单独一个入口
			function setTop(key, value) {
				setForm((prev) => (prev ? Object.assign({}, prev, { [key]: value }) : prev))
			}

			// bridge 里还嵌着 events，单独给两个入口
			function patchBridge(key, value) {
				setForm((prev) => (prev ? Object.assign({}, prev, { bridge: Object.assign({}, prev.bridge, { [key]: value }) }) : prev))
			}
			function patchBridgeEvent(key, value) {
				setForm((prev) => (prev ? Object.assign({}, prev, {
					bridge: Object.assign({}, prev.bridge, { events: Object.assign({}, prev.bridge.events, { [key]: value }) }),
				}) : prev))
			}
			function patchBridgeCoalesce(key, value) {
				setForm((prev) => (prev ? Object.assign({}, prev, {
					bridge: Object.assign({}, prev.bridge, { coalesce: Object.assign({}, prev.bridge.coalesce, { [key]: value }) }),
				}) : prev))
			}
			function patchWeather(key, value) {
				setForm((prev) => (prev ? Object.assign({}, prev, { weather: Object.assign({}, prev.weather, { [key]: value }) }) : prev))
			}
			function patchTime(key, value) {
				setForm((prev) => (prev ? Object.assign({}, prev, { time: Object.assign({}, prev.time, { [key]: value }) }) : prev))
			}
			function patchGroupPoll(key, value) {
				setForm((prev) => (prev ? Object.assign({}, prev, { groupPoll: Object.assign({}, prev.groupPoll, { [key]: value }) }) : prev))
			}

			async function save() {
				if (!form) return
				const groupPollError = validateGroupPollForm(form.groupPoll)
				if (groupPollError) {
					setStatus({ loading: false, error: groupPollError, saved: "", saving: false })
					return
				}
				setStatus(Object.assign({}, status, { saving: true, error: "", saved: "" }))
				try {
					const res = await fetch(ENDPOINT, {
						method: "POST",
						headers: { "content-type": "application/json", "x-mc-ops-client": "1" },
						body: JSON.stringify(form),
					})
					const data = await res.json()
					if (!res.ok) throw new Error(data.error || ("HTTP " + res.status))
					setStatus({ loading: false, error: "", saved: "已应用，马上生效", saving: false })
				} catch (err) {
					setStatus({ loading: false, error: String(err && err.message ? err.message : err), saved: "", saving: false })
				}
			}

			async function submitOwner(kind, value) {
				setStatus(Object.assign({}, status, { saving: true, error: "", saved: "" }))
				try {
					const payload = Object.assign({}, form || {})
					payload[kind] = value
					const res = await fetch(ENDPOINT, {
						method: "POST",
						headers: { "content-type": "application/json", "x-mc-ops-client": "1" },
						body: JSON.stringify(payload),
					})
					const data = await res.json()
					if (!res.ok) throw new Error(data.error || ("HTTP " + res.status))
					setOwners(Array.isArray(data.owners) ? data.owners : owners)
					setNewOwner("")
					setStatus({ loading: false, error: "", saved: kind === "addOwner" ? "已添加服主" : "已移除", saving: false })
				} catch (err) {
					setStatus({ loading: false, error: String(err && err.message ? err.message : err), saved: "", saving: false })
				}
			}

			if (status.loading) return h("div", { style: hintStyle }, "正在读取配置…")
			if (status.error && !form) return h("div", { style: { color: "#d9534f", fontSize: 13 } }, "读取失败：" + status.error)
			if (!form) return null

			// 顶部和底部各放一份，长表单不用滚到底才能应用
			function actions() {
				return h("div", { style: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" } },
					h("button", { type: "button", style: Object.assign({}, buttonStyle, primaryButtonStyle), onClick: () => void save(), disabled: status.saving }, status.saving ? "应用中…" : "应用"),
					h("button", { type: "button", style: buttonStyle, onClick: () => void load(), disabled: status.saving }, "重新读取"),
					status.saved ? h("span", { style: Object.assign({}, statusStyle, { color: "#3c9a5f" }) }, status.saved) : null,
					status.error ? h("span", { style: Object.assign({}, statusStyle, { color: "#d9534f" }) }, status.error) : null)
			}

			const progressPct = Math.max(0, Math.min(100, Number.isFinite(Number(upd.progress)) ? Number(upd.progress) : 0))
			const progressColor = upd.busy ? "#2f7de1" : (upd.updateOk ? "#3c9a5f" : "#d9534f")
			const progressView = (upd.busy || progressPct > 0)
				? h("div", { style: { flex: "1 1 260px", minWidth: 220, maxWidth: 480, display: "flex", flexDirection: "column", gap: 4 } },
					h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, fontSize: 11, opacity: 0.8 } },
						h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
							upd.phase || (upd.busy ? "更新中…" : "")),
						h("span", { style: { flex: "0 0 auto", fontVariantNumeric: "tabular-nums" } }, Math.round(progressPct) + "%")),
					h("div", {
						role: "progressbar",
						"aria-label": "更新进度",
						"aria-valuemin": 0,
						"aria-valuemax": 100,
						"aria-valuenow": Math.round(progressPct),
						style: { width: "100%", height: 8, borderRadius: 999, background: "rgba(127,127,127,0.22)", overflow: "hidden" },
					},
						h("div", { style: {
							width: progressPct + "%",
							height: "100%",
							borderRadius: 999,
							background: progressColor,
							transition: "width 300ms ease, background 200ms ease",
						} })))
				: null

			const updateRow = h("div", {
				style: {
					display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap",
					padding: "10px 12px", borderRadius: 8, background: "rgba(127,127,127,0.10)", marginBottom: 12,
				},
			},
				upd.checking
					? h("span", { style: hintStyle }, "正在检查更新…")
					: (upd.info && upd.info.hasUpdate)
						? h("button", {
							type: "button",
							style: Object.assign({}, buttonStyle, { background: "#2f7de1", color: "#fff", border: "1px solid #2f7de1", fontWeight: 600 }),
							disabled: upd.busy,
							onClick: () => void doUpdate(),
						}, upd.busy ? "更新中…" : ("新版本 v" + upd.info.latest))
						: h("span", { style: hintStyle }, "当前版本号为 " + ((upd.info && upd.info.current) || "?")),
				progressView,
				h("button", {
					type: "button",
					style: Object.assign({}, buttonStyle, { padding: "3px 10px", fontSize: 12 }),
					disabled: upd.busy || upd.checking,
					onClick: () => void checkUpdate(true),
				}, "检查更新"),
				upd.msg ? h("span", { style: hintStyle }, upd.msg) : null,
			)

			return h("div", { style: box },
				updateRow,
				actions(),
				h("div", null,
					h("div", { style: titleStyle }, "服主绑定"),
					h("div", { style: hintStyle }, "填 QQ 号（openid）加服主。不知道自己 ID：在群里 @ 机器人 说「我的 ID 是多少」，它会把你消息开头 [昵称 (ID)] 里那串念给你。"),
				),
				h("div", { style: groupStyle },
					h("div", { style: { borderTop: "1px solid rgba(127,127,127,0.22)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 } },
						h("div", { style: labelStyle }, "服主名单（" + owners.length + "）"),
						owners.length
							? owners.map((id) => h("div", { key: id, style: { display: "flex", alignItems: "center", gap: 10 } },
								h("code", { style: { fontSize: 12, opacity: 0.85 } }, id),
								h("button", { type: "button", style: Object.assign({}, buttonStyle, { padding: "3px 10px", fontSize: 12 }), onClick: () => void submitOwner("removeOwner", id), disabled: status.saving }, "移除")))
							: h("div", { style: hintStyle }, "还没有服主。在下面填 QQ 号加一个。"),
						h("div", { style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } },
							h("input", { style: Object.assign({}, inputStyle, { flex: "1 1 260px" }), value: newOwner, placeholder: "群消息里 [昵称 (ID)] 括号中的那串", onChange: (e) => setNewOwner(e.target.value) }),
							h("button", { type: "button", style: buttonStyle, onClick: () => void submitOwner("addOwner", newOwner.trim()), disabled: status.saving || newOwner.trim().length < 8 }, "添加为服主")),
						h("div", { style: hintStyle }, "面板在本机操作，等价于在服务器上执行 owner-add，不需要口令。"),
					),
				),
				h("div", null,
					h("div", { style: titleStyle }, "服务器"),
					h("div", { style: hintStyle }, "Minecraft 服务器目录与 RCON。改完即时生效，无需重启。"),
				),
				h("div", { style: groupStyle },
					h(Field, { label: "服务器目录", hint: "含 server.properties、mods、java 子目录的路径，例如 D:\\server" },
						h(TextInput, { value: form.server.dir, placeholder: "D:\\server", onChange: (x) => patch("server", "dir", x) })),
					h(Field, { label: "RCON 端口" },
						h(NumberInput, { value: form.server.rconPort, onChange: (x) => patch("server", "rconPort", x) })),
					h(Field, { label: "RCON 密码", hint: "留空则从 server.properties 里读取" },
						h(TextInput, { value: form.server.rconPassword, placeholder: "留空 = 自动读取", onChange: (x) => patch("server", "rconPassword", x) })),
					h(Field, { label: "注入范围" },
						h("select", { style: inputStyle, value: form.persona.scope, onChange: (e) => patch("persona", "scope", e.target.value) },
							h("option", { value: "qq" }, "只注入 QQ 群/私聊"),
							h("option", { value: "all" }, "所有会话"),
							h("option", { value: "none" }, "关闭人设注入"))),
				),
				h("div", null,
					h("div", { style: titleStyle }, "白名单"),
					h("div", { style: hintStyle }, "白名单本身由 server.properties 的 white-list 控制；这里显示当前状态，并配置「新玩家 AI 限制」。要一键把绑定名单同步进白名单并开启，用 mc_server 的 whitelist-sync（仅服主）。"),
				),
				h("div", { style: groupStyle },
					h("div", { style: Object.assign({}, hintStyle, { color: (whitelistState && whitelistState.enabled) ? "#3c9a5f" : "#d9534f" }) },
						whitelistState
							? ((whitelistState.enabled ? "● 白名单已开启" : "○ 白名单未开启")
								+ " · 名单 " + whitelistState.count + " 人"
								+ (whitelistState.enforce ? " · 强制踢出未入名单玩家" : ""))
							: "白名单状态未知（点「重新读取」刷新）"),
					h(Toggle, { label: "白名单新玩家 AI 限制（默认开启）", value: form.ai.playtimeGate, onChange: (x) => patch("ai", "playtimeGate", x) }),
					h(Field, { label: "游戏时长门槛（分钟）", hint: "白名单开启时，绑定玩家玩够这么久之前不能让小铜操作服务器；默认 60" },
						h(NumberInput, { value: form.ai.minPlaytimeMinutes, onChange: (x) => patch("ai", "minPlaytimeMinutes", x) })),
					h(Field, { label: "免门槛游戏名", hint: "逗号分隔。服主自己的号填这里，不看绑定、不看时长；绑定了服主 QQ 的号本来就不用填" },
						h(TextInput, { value: form.ai.trustedPlayers, placeholder: "MoooGuuu", onChange: (x) => patch("ai", "trustedPlayers", x) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "连接方式"),
					h("div", { style: hintStyle }, "启停和后台指令走哪条路。服务器就在这台机器上选「本机」；托管在翼龙面板上选「Pterodactyl」。状态、日志这些只读操作不受影响。"),
				),
				h("div", { style: groupStyle },
					h(Field, { label: "写操作走哪里" },
						h("select", { style: inputStyle, value: form.adapter, onChange: (e) => setTop("adapter", e.target.value) },
							h("option", { value: "local" }, "本机（直接跑脚本，默认）"),
							h("option", { value: "panel" }, "Pterodactyl 面板（HTTP API）"))),
					form.adapter === "panel"
						? h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
							h(Field, { label: "面板地址", hint: "例如 https://panel.example.com，不要带结尾斜杠" },
								h(TextInput, { value: form.panel.url, placeholder: "https://…", onChange: (x) => patch("panel", "url", x) })),
							h(Field, { label: "服务器 ID", hint: "面板里这台服务器 URL 的最后一段（8 位短 ID）" },
								h(TextInput, { value: form.panel.serverId, placeholder: "a1b2c3d4", onChange: (x) => patch("panel", "serverId", x) })),
							h(Field, { label: "客户端 API Key", hint: "面板 → Account → API Credentials 生成，ptlc_ 开头" },
								h(TextInput, { value: form.panel.clientApiKey, placeholder: "ptlc_…", onChange: (x) => patch("panel", "clientApiKey", x) })))
						: h("div", { style: hintStyle }, "当前用本机脚本启停，不需要面板配置。"),
				),
				h("div", null,
					h("div", { style: titleStyle }, "人设"),
					h("div", { style: hintStyle }, "默认是小铜。改名字和语气只需要改这里，代码不用动。"),
				),
				h("div", { style: groupStyle },
					h(Toggle, { label: "启用自定义人设", value: form.persona.enabled, onChange: (x) => patch("persona", "enabled", x) }),
					h(Field, { label: "名字" },
						h(TextInput, { value: form.persona.name, placeholder: "小铜", onChange: (x) => patch("persona", "name", x) })),
					h(Field, { label: "人设正文", hint: "留空则使用内置的小铜设定；写得越具体，语气越稳。" },
						h("textarea", { style: textareaStyle, value: form.persona.text, placeholder: "你在 QQ 群里叫「小铜」，二十来岁……", onChange: (e) => patch("persona", "text", e.target.value) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "权限"),
					h("div", { style: hintStyle }, "玩家能做什么、服主授权窗口多长。受保护区域（world、ops\\data、白名单）始终要投票。"),
				),
				h("div", { style: groupStyle },
					h(Toggle, { label: "允许玩家改服务器目录下的普通文件（kubejs/config 等）", value: form.ops.allowPlayerWrite, onChange: (x) => patch("ops", "allowPlayerWrite", x) }),
					h(Field, { label: "服主授权窗口（小时）", hint: "服主确认后，该会话可以改文件、执行命令的时长" },
						h(NumberInput, { value: form.ops.grantHours, onChange: (x) => patch("ops", "grantHours", x) })),
					h(Field, { label: "创建服主口令冷却（秒）" },
						h(NumberInput, { value: form.ops.riskApprovalSeconds, onChange: (x) => patch("ops", "riskApprovalSeconds", x) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "投票"),
					h("div", { style: hintStyle }, "改 world / ops\\data / 白名单 这类受保护区域时走的流程。"),
				),
				h("div", { style: groupStyle },
					h(Field, { label: "通过需要几位同意", hint: "默认 2 位" },
						h(NumberInput, { value: form.vote.approveNeed, onChange: (x) => patch("vote", "approveNeed", x) })),
					h(Field, { label: "几位反对就作废", hint: "默认 1，也就是一票否决；改成 2 就要两个人反对才作废" },
						h(NumberInput, { value: form.vote.rejectNeed, onChange: (x) => patch("vote", "rejectNeed", x) })),
					h(Field, { label: "多久没凑够自动作废（分钟）", hint: "默认 15 分钟；到点没满票就变成「已过期」，不再占用待确认名额" },
						h(NumberInput, { value: form.vote.timeoutMinutes, onChange: (x) => patch("vote", "timeoutMinutes", x) })),
					h(Toggle, { label: "允许一票否决（凑够同意票之前有人反对就作废）", value: form.vote.vetoEnabled, onChange: (x) => patch("vote", "vetoEnabled", x) }),
					h(Field, { label: "受保护路径", hint: "逗号分隔，改动这些位置要走投票。默认 world, ops/data, whitelist" },
						h(TextInput, { value: form.vote.protectedPaths, placeholder: "world, ops/data, whitelist", onChange: (x) => patch("vote", "protectedPaths", x) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "游戏内天气投票"),
					h("div", { style: hintStyle }, "玩家在游戏里用 /weather 改天气，在线人少直接生效、人多时 /vote 投票。配置写到服务器 config/mcai-weather.json，改完即时生效（需要 mcai mod 1.2.0+）。"),
				),
				h("div", { style: groupStyle },
					h(Toggle, { label: "允许玩家改天气（/weather）", value: form.weather.enabled, onChange: (x) => patchWeather("enabled", x) }),
					h(Field, { label: "在线不超过几人时直接生效", hint: "默认 2：0-2 人直接改；3 人及以上发起投票" },
						h(NumberInput, { value: form.weather.directThreshold, onChange: (x) => patchWeather("directThreshold", x) })),
					h(Field, { label: "投票需要几人同意", hint: "默认 2；发起人自动算 1 票同意" },
						h(NumberInput, { value: form.weather.approveNeed, onChange: (x) => patchWeather("approveNeed", x) })),
					h(Field, { label: "几人反对就作废", hint: "默认 1 = 一票否决" },
						h(NumberInput, { value: form.weather.rejectNeed, onChange: (x) => patchWeather("rejectNeed", x) })),
					h(Field, { label: "投票有效期（秒）", hint: "默认 60 秒；到点没结果自动作废" },
						h(NumberInput, { value: form.weather.timeoutSeconds, onChange: (x) => patchWeather("timeoutSeconds", x) })),
					h(Field, { label: "发起冷却（秒）", hint: "同一玩家两次 /weather 的最小间隔，默认 60 秒，0 = 不限" },
						h(NumberInput, { value: form.weather.cooldownSeconds, onChange: (x) => patchWeather("cooldownSeconds", x) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "游戏内时间投票"),
					h("div", { style: hintStyle }, "默认关闭。开启后玩家可以要求改时间（白天 / 夜晚 / 中午 / 午夜…）：在线人少直接生效，人多在游戏聊天栏投票，其他玩家发「同意 / 反对」。由插件自己实现，不需要 mod。"),
				),
				h("div", { style: groupStyle },
					h(Toggle, { label: "允许玩家投票改时间（默认关闭）", value: form.time.enabled, onChange: (x) => patchTime("enabled", x) }),
					h(Field, { label: "在线不超过几人时直接生效", hint: "默认 2：0-2 人直接改；3 人及以上发起投票" },
						h(NumberInput, { value: form.time.directThreshold, onChange: (x) => patchTime("directThreshold", x) })),
					h(Field, { label: "投票需要几人同意", hint: "默认 2；发起人自动算 1 票同意" },
						h(NumberInput, { value: form.time.approveNeed, onChange: (x) => patchTime("approveNeed", x) })),
					h(Field, { label: "几人反对就作废", hint: "默认 1 = 一票否决" },
						h(NumberInput, { value: form.time.rejectNeed, onChange: (x) => patchTime("rejectNeed", x) })),
					h(Field, { label: "投票有效期（秒）", hint: "默认 60 秒；到点没结果自动作废" },
						h(NumberInput, { value: form.time.timeoutSeconds, onChange: (x) => patchTime("timeoutSeconds", x) })),
					h(Field, { label: "发起冷却（秒）", hint: "同一玩家两次发起的最小间隔，默认 60 秒，0 = 不限" },
						h(NumberInput, { value: form.time.cooldownSeconds, onChange: (x) => patchTime("cooldownSeconds", x) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "QQ 群意见投票"),
					h("div", { style: hintStyle }, "独立于「权限放行投票」和游戏内天气/时间投票，只做群意见汇总，不会自动放权、执行命令或修改服务器。默认不公开投票人、每人单选、单群同时 1 个投票；保存后立即生效。"),
				),
				h("div", { style: groupStyle },
					h(Toggle, { label: "启用群意见投票（默认开启）", value: form.groupPoll.enabled, onChange: (x) => patchGroupPoll("enabled", x) }),
					h(Toggle, { label: "允许普通群成员发起（默认开启；关闭后仅服主可发起）", value: form.groupPoll.allowMemberCreate, onChange: (x) => patchGroupPoll("allowMemberCreate", x) }),
					h(Toggle, { label: "未明确说明时默认不公开投票人（推荐开启）", value: form.groupPoll.defaultAnonymous, onChange: (x) => patchGroupPoll("defaultAnonymous", x) }),
					h(Field, { label: "默认有效期（分钟）", hint: "发起时没写截止时间使用；默认 1440（24 小时），范围 1–43200，不能超过最长有效期" },
						h(NumberInput, { value: form.groupPoll.defaultDurationMinutes, min: 1, max: 43200, onChange: (x) => patchGroupPoll("defaultDurationMinutes", x) })),
					h(Field, { label: "最短有效期（秒）", hint: "默认 30 秒，范围 5–86400" },
						h(NumberInput, { value: form.groupPoll.minDurationSeconds, min: 5, max: 86400, onChange: (x) => patchGroupPoll("minDurationSeconds", x) })),
					h(Field, { label: "最长有效期（天）", hint: "默认 7 天，范围 1–30；延期后从创建算起也不能超过这个上限" },
						h(NumberInput, { value: form.groupPoll.maxDurationDays, min: 1, max: 30, onChange: (x) => patchGroupPoll("maxDurationDays", x) })),
					h(Field, { label: "最多选项数", hint: "默认 12 项，范围 2–12" },
						h(NumberInput, { value: form.groupPoll.maxOptions, min: 2, max: 12, onChange: (x) => patchGroupPoll("maxOptions", x) })),
					h(Field, { label: "每个选项最多字数", hint: "默认 40 字，范围 10–80" },
						h(NumberInput, { value: form.groupPoll.optionMaxChars, min: 10, max: 80, onChange: (x) => patchGroupPoll("optionMaxChars", x) })),
					h(Field, { label: "限定多选时每人最多选几项", hint: "默认 5 项，范围 1–12，且不能超过最多选项数；单选始终只能选 1 项" },
						h(NumberInput, { value: form.groupPoll.maxSelectable, min: 1, max: 12, onChange: (x) => patchGroupPoll("maxSelectable", x) })),
					h(Field, { label: "同群最多同时进行几个投票", hint: "默认 1 个，范围 1–20；大于 1 后投/改/撤/结果/结束等命令都必须带投票编号" },
						h(NumberInput, { value: form.groupPoll.maxActivePerGroup, min: 1, max: 20, onChange: (x) => patchGroupPoll("maxActivePerGroup", x) })),
					h(Field, { label: "每人每天最多发起次数", hint: "按主机本地自然日；默认 5 次，范围 1–1000" },
						h(NumberInput, { value: form.groupPoll.maxCreatePerMemberPerDay, min: 1, max: 1000, onChange: (x) => patchGroupPoll("maxCreatePerMemberPerDay", x) })),
					h(Field, { label: "投票说明最多字数", hint: "默认 200 字，范围 20–1000" },
						h(NumberInput, { value: form.groupPoll.descriptionMaxChars, min: 20, max: 1000, onChange: (x) => patchGroupPoll("descriptionMaxChars", x) })),
					h(Field, { label: "每群保留已结束/取消投票数", hint: "默认最近 100 个，范围 10–1000；进行中的投票永不裁剪" },
						h(NumberInput, { value: form.groupPoll.historyMaxPerGroup, min: 10, max: 1000, onChange: (x) => patchGroupPoll("historyMaxPerGroup", x) })),
					h(Field, { label: "已结束/取消历史保留天数", hint: "默认 90 天，范围 1–3650；超过条数或天数的旧记录会被裁剪" },
						h(NumberInput, { value: form.groupPoll.historyRetentionDays, min: 1, max: 3650, onChange: (x) => patchGroupPoll("historyRetentionDays", x) })),
					h(Field, { label: "需要确认的预览有效时间（秒）", hint: "默认 300 秒，范围 30–3600；过期后需重新发起" },
						h(NumberInput, { value: form.groupPoll.confirmTimeoutSeconds, min: 30, max: 3600, onChange: (x) => patchGroupPoll("confirmTimeoutSeconds", x) })),
					h(Field, { label: "每群每分钟终局公告上限", hint: "只用于到点自动结算的主动公告；默认 2 条，范围 1–20（给群服互通留余量，官方约 20）" },
						h(NumberInput, { value: form.groupPoll.maxSendPerMinute, min: 1, max: 20, onChange: (x) => patchGroupPoll("maxSendPerMinute", x) })),
					h(Field, { label: "每群每天终局公告上限", hint: "默认 100 条，范围 1–1000（给群服互通默认 900 留余量；官方约 1000）" },
						h(NumberInput, { value: form.groupPoll.maxSendPerDay, min: 1, max: 1000, onChange: (x) => patchGroupPoll("maxSendPerDay", x) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "游戏内 AI（/ai）"),
					h("div", { style: hintStyle }, "玩家在游戏里 /ai 内容 和小铜对话。白名单开启时，绑定游戏账号但时长不够的新玩家只能聊天，不能让小铜操作服务器（默认开启，门槛 60 分钟）。"),
				),
				h("div", { style: groupStyle },
					h(Toggle, { label: "允许游戏内 /ai 对话", value: form.ai.enabled, onChange: (x) => patch("ai", "enabled", x) }),
					h(Field, { label: "本地端口", hint: "mod 连接的端口，默认 8765（只监听 127.0.0.1）" },
						h(NumberInput, { value: form.ai.port, onChange: (x) => patch("ai", "port", x) })),
					h(Field, { label: "等待回复超时（秒）", hint: "默认 60 秒" },
						h(NumberInput, { value: form.ai.timeoutSeconds, onChange: (x) => patch("ai", "timeoutSeconds", x) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "AI 市场接口（AIMCmarket）"),
					h("div", { style: hintStyle }, "默认关闭。打开后 AIMCmarket 模组可以用 /mc-exchange 做结构化解析、市场新闻、财报、招股书和 AI 政府政策；关掉时这个接口直接回 404，不建会话、不花 token，其它功能不受影响。和小铜的 /ai 共用同一个本地端口（ai.port）。"),
				),
				h("div", { style: groupStyle },
					h(Toggle, { label: "开启 /mc-exchange（默认关闭）", value: form.exchange.enabled, onChange: (x) => patch("exchange", "enabled", x) }),
					h(Field, { label: "单次请求超时（秒）", hint: "默认 20 秒；超时、模型报错或输出不是合法 JSON 都返回 ok:false，由模组自己降级" },
						h(NumberInput, { value: form.exchange.timeoutSeconds, onChange: (x) => patch("exchange", "timeoutSeconds", x) })),
					h(Field, { label: "每分钟最多请求数", hint: "全局滑动窗口，默认 30；超了返回 429 rate limited" },
						h(NumberInput, { value: form.exchange.maxPerMinute, onChange: (x) => patch("exchange", "maxPerMinute", x) })),
					h(Field, { label: "context 最大字符数", hint: "默认 20000；超了服务端截断再发给模型，不会把请求搞崩" },
						h(NumberInput, { value: form.exchange.maxContextChars, onChange: (x) => patch("exchange", "maxContextChars", x) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "群服互通"),
					h("div", { style: hintStyle }, "把游戏内聊天直接转发到 QQ 群。走机器人自己的接口，不经过 AI、不消耗 token。"),
				),
				h("div", { style: groupStyle },
					bridgeState
						? h("div", { style: { display: "flex", flexDirection: "column", gap: 3 } },
							h("div", { style: Object.assign({}, hintStyle, { color: bridgeState.running ? "#3c9a5f" : "#d9534f" }) },
								(bridgeState.running ? "● 运行中" : "○ 未运行")
								+ " · 在线 " + ((bridgeState.online || []).length) + " 人"
								+ " · 今日已发 " + (bridgeState.sentToday || 0) + " 条"
								+ (bridgeState.lastError ? " · ⚠ " + bridgeState.lastError : "")),
							bridgeState.coalesce ? h("div", { style: hintStyle }, describeCoalesce(bridgeState.coalesce)) : null)
						: null,
					h(Toggle, { label: "启用群服互通", value: form.bridge.enabled, onChange: (x) => patchBridge("enabled", x) }),
					h(Field, { label: "运行模式", hint: "auto 只有人玩的时候才转发（推荐）；on 一直转发；off 完全关闭" },
						h("select", { style: inputStyle, value: form.bridge.mode, onChange: (e) => patchBridge("mode", e.target.value) },
							h("option", { value: "auto" }, "有玩家时开启（默认）"),
							h("option", { value: "on" }, "常开启"),
							h("option", { value: "off" }, "常关闭"))),
					h(Field, { label: "转发到哪些群", hint: "首次不用填：在群里 @ 一次小铜，插件会自动发现；留空 = 自动（上次记住 → 最近捕获），重装插件不会丢" },
						h(TextInput, { value: form.bridge.groups, placeholder: "留空 = 自动（上次记住的群）", onChange: (x) => patchBridge("groups", x) })),
					h(Field, { label: "除聊天外还转发", hint: "聊天始终转发。进服/退服默认关（会刷屏），死亡消息默认开" },
						h("div", { style: { display: "flex", gap: 18, flexWrap: "wrap" } },
							h(Toggle, { label: "玩家加入（默认关）", value: form.bridge.events.join, onChange: (x) => patchBridgeEvent("join", x) }),
							h(Toggle, { label: "玩家离开（默认关）", value: form.bridge.events.leave, onChange: (x) => patchBridgeEvent("leave", x) }),
							h(Toggle, { label: "死亡消息（默认开）", value: form.bridge.events.death, onChange: (x) => patchBridgeEvent("death", x) }))),
					h(Field, { label: "合并窗口", hint: "多条游戏消息合成一条再发。自动：人少话稀马上发，人多话密多攒几秒" },
						h("select", { style: inputStyle, value: form.bridge.coalesce.mode, onChange: (e) => patchBridgeCoalesce("mode", e.target.value) },
							h("option", { value: "auto" }, "自动调整（推荐）"),
							h("option", { value: "fixed" }, "固定窗口"))),
					form.bridge.coalesce.mode === "fixed"
						? h(Field, { label: "固定窗口（毫秒）", hint: "这段时间内的多条消息合成一条，默认 3000" },
							h(NumberInput, { value: form.bridge.coalesceMs, onChange: (x) => patchBridge("coalesceMs", x) }))
						: h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
							h(Field, { label: "最短等待（毫秒）", hint: "冷场、人少时按这个来，默认 1000" },
								h(NumberInput, { value: form.bridge.coalesce.minMs, onChange: (x) => patchBridgeCoalesce("minMs", x) })),
							h(Field, { label: "最长等待（毫秒）", hint: "再热闹最多攒这么久就发，默认 6000" },
								h(NumberInput, { value: form.bridge.coalesce.maxMs, onChange: (x) => patchBridgeCoalesce("maxMs", x) })),
							h(Field, { label: "参考最近几条发言", hint: "用最近 2-6 条游戏内发言的间隔算节奏，默认 3" },
								h(NumberInput, { value: form.bridge.coalesce.sampleSize, onChange: (x) => patchBridgeCoalesce("sampleSize", x) })),
							h(Field, { label: "冷场判定（毫秒）", hint: "超过这么久没说话就算冷场，直接按最短等待；半天没人上线也不会把间隔越拖越长。默认 20000" },
								h(NumberInput, { value: form.bridge.coalesce.quietMs, onChange: (x) => patchBridgeCoalesce("quietMs", x) })),
							h(Field, { label: "满档在线人数", hint: "在线人数到这个值算「人多」，默认 6" },
								h(NumberInput, { value: form.bridge.coalesce.fullPlayers, onChange: (x) => patchBridgeCoalesce("fullPlayers", x) })),
							h(Field, { label: "满活跃间隔（毫秒）", hint: "相邻两条发言间隔小于这个值算「话密」，默认 2000" },
								h(NumberInput, { value: form.bridge.coalesce.fastMs, onChange: (x) => patchBridgeCoalesce("fastMs", x) }))),
					h(Field, { label: "每群每天发送上限", hint: "官方上限 1000 条/天，默认 900 留余量" },
						h(NumberInput, { value: form.bridge.maxPerDay, onChange: (x) => patchBridge("maxPerDay", x) })),
					h(Field, { label: "AppID", hint: "留空自动从本机 qqbot 配置读取，一般不用填" },
						h(TextInput, { value: form.bridge.appId, placeholder: "留空 = 自动", onChange: (x) => patchBridge("appId", x) })),
					h(Field, { label: "AppSecret", hint: "同上，留空自动读" },
						h(TextInput, { value: form.bridge.appSecret, placeholder: "留空 = 自动", onChange: (x) => patchBridge("appSecret", x) })),
				),
				h("div", null,
					h("div", { style: titleStyle }, "功能开关"),
					h("div", { style: hintStyle }, "逐项决定群友能做什么。关掉的那一项，玩家调用会被直接拒绝（服主不受影响）。"),
				),
				h("div", { style: groupStyle },
					h(Toggle, { label: "投票放权（改 world / ops\\data / 白名单）", value: form.permissions.voteEscalation, onChange: (x) => patch("permissions", "voteEscalation", x) }),
					h(Toggle, { label: "允许玩家改 KubeJS 配方（kubejs/）", value: form.permissions.kubejsEdit, onChange: (x) => patch("permissions", "kubejsEdit", x) }),
					h(Toggle, { label: "允许玩家改 config / defaultconfigs / server.properties", value: form.permissions.configEdit, onChange: (x) => patch("permissions", "configEdit", x) }),
					h(Toggle, { label: "服务器关闭时允许玩家开服", value: form.permissions.playerStart, onChange: (x) => patch("permissions", "playerStart", x) }),
					h(Toggle, { label: "服务器崩溃/假死时允许玩家重启", value: form.permissions.playerRestart, onChange: (x) => patch("permissions", "playerRestart", x) }),
					h(Toggle, { label: "允许玩家停服", value: form.permissions.playerStop, onChange: (x) => patch("permissions", "playerStop", x) }),
					h(Toggle, { label: "允许玩家切自己的游戏模式", value: form.permissions.gamemodeSwitch, onChange: (x) => patch("permissions", "gamemodeSwitch", x) }),
					h(Toggle, { label: "允许玩家游戏内广播（say）", value: form.permissions.say, onChange: (x) => patch("permissions", "say", x) }),
					h(Toggle, { label: "允许玩家把文件发到群里", value: form.permissions.fileSend, onChange: (x) => patch("permissions", "fileSend", x) }),
				),
				actions(),
			)
		}

		function PageBody() {
			return h("div", { style: { padding: "16px 4px", maxWidth: 720 } },
				h("div", { style: { fontSize: 18, fontWeight: 700, marginBottom: 4 } }, "Minecraft 服务器"),
				h("div", { style: Object.assign({}, hintStyle, { marginBottom: 14 }) }, "改完即时生效。受保护区域（world、ops\\data、白名单）仍然要两位群友投票，这里改不了。"),
				h(ConfigPanel),
			)
		}

		function apply(ctx) {
			const slots = ctx.slots
			if (slots === void 0) return
			// 1) 插件详情页里的配置块
			ctx.effect(() => slots.inject("plugins.bundle.config", () => slots.register({
				name: "plugins.bundle.config",
				key: PACKAGE_NAME,
			}, ConfigPanel)))
			// 2) 设置左侧独立入口（和「QQ 机器人」并列），保证一定看得见
			ctx.effect(() => slots.inject("settings.section", () => slots.register({
				name: "settings.section",
				id: "mc-server-ops",
				order: 9,
				label: "MC 服务器",
			}, PageBody)))
		}

		const inject = ["slots"]
		const name = "mc-server-ops-client"
		const exportsObj = { apply, inject, name }
		return exportsObj
	}
});
