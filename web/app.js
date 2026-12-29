/**
 * 机械设计 · 在线刷题助手
 * 多端浏览器通用，支持 PWA 离线缓存、跨设备答题卡/收藏夹/错题本/笔记/自定义题库智能合并同步、
 * 一键提交 GitHub 题目纠错 Issue，以及网页端题目导入与 AI Agent 自动化提示词。
 */
(function () {
  const STORAGE_KEY = 'mech_quiz_state_v1';
  const SYNC_CFG_KEY = 'mech_quiz_sync_cfg_v1';
  const LAST_SESSION_KEY = 'mech_quiz_last_session_v1';
  const GITHUB_REPO = 'hwh-1190/mech-design-quiz';
  const ASSET_VERSION = 'v18';

  const CHAPTERS = [
    '总论与疲劳强度',
    '螺纹连接',
    '键花键与销连接',
    '带传动',
    '链传动',
    '齿轮传动',
    '蜗杆传动',
    '轴与联轴器',
    '滚动轴承',
    '滑动轴承',
    '弹簧与其他',
    '标准件标记',
  ];

  const BASE_QUESTIONS = Array.isArray(window.QUIZ_QUESTIONS) ? window.QUIZ_QUESTIONS : [];

  // ---------------- Resilient IndexedDB Backup (survives network/cache churn) ----------------
  const IDBStore = {
    _dbPromise: null,
    open() {
      if (this._dbPromise) return this._dbPromise;
      this._dbPromise = new Promise((resolve) => {
        if (!window.indexedDB) return resolve(null);
        try {
          const req = indexedDB.open('mech_quiz_persist_db', 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch (e) {
          resolve(null);
        }
      });
      return this._dbPromise;
    },
    async get(key) {
      const db = await this.open();
      if (!db) return null;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction('kv', 'readonly');
          const req = tx.objectStore('kv').get(key);
          req.onsuccess = () => resolve(req.result ?? null);
          req.onerror = () => resolve(null);
        } catch (e) {
          resolve(null);
        }
      });
    },
    async set(key, val) {
      const db = await this.open();
      if (!db) return;
      return new Promise((resolve) => {
        try {
          const tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put(val, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch (e) {
          resolve();
        }
      });
    },
  };

  // ---------------- State Helpers ----------------
  function emptyState() {
    return {
      version: 2,
      updatedAt: 0,
      favorites: {},       // qid -> { active, updatedAt }
      wrongBook: {},       // qid -> { active, count, lastWrong, updatedAt }
      answered: {},        // qid -> { choice, correct, updatedAt }
      notes: {},           // qid -> { text, updatedAt }
      customQuestions: {}, // qid -> { active, q: {...}, updatedAt }
      examHistory: [],
      settings: {
        theme: 'light',
        fontScale: 1,
        autoRemoveWrong: false,
        dedup: true,
      },
    };
  }

  function loadStateSync() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const st = emptyState();
        Object.assign(st, parsed);
        st.settings = Object.assign(emptyState().settings, parsed.settings || {});
        st.customQuestions = parsed.customQuestions || {};
        return st;
      }
    } catch (e) {}
    return emptyState();
  }

  function loadSyncCfgSync() {
    try {
      return JSON.parse(localStorage.getItem(SYNC_CFG_KEY) || '{}');
    } catch (e) {
      return {};
    }
  }

  function saveSyncCfg(cfg) {
    try {
      localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(cfg));
    } catch (e) {}
    IDBStore.set(SYNC_CFG_KEY, cfg).catch(() => {});
  }

  function mergeStates(a, b) {
    const out = emptyState();
    const mergeMap = (key) => {
      const ma = (a && a[key]) || {};
      const mb = (b && b[key]) || {};
      const res = {};
      const keys = new Set([...Object.keys(ma), ...Object.keys(mb)]);
      for (const k of keys) {
        const va = ma[k];
        const vb = mb[k];
        if (va && !vb) res[k] = va;
        else if (vb && !va) res[k] = vb;
        else {
          const ta = va.updatedAt || 0;
          const tb = vb.updatedAt || 0;
          const win = tb >= ta ? Object.assign({}, vb) : Object.assign({}, va);
          if (key === 'wrongBook') {
            win.count = Math.max(va.count || 0, vb.count || 0);
          }
          res[k] = win;
        }
      }
      return res;
    };
    out.favorites = mergeMap('favorites');
    out.wrongBook = mergeMap('wrongBook');
    out.answered = mergeMap('answered');
    out.notes = mergeMap('notes');
    out.customQuestions = mergeMap('customQuestions');

    const histMap = new Map();
    for (const h of [...((a && a.examHistory) || []), ...((b && b.examHistory) || [])]) {
      const id = h.id || `${h.date}_${h.score}`;
      histMap.set(id, h);
    }
    out.examHistory = Array.from(histMap.values())
      .sort((x, y) => (y.date || 0) - (x.date || 0))
      .slice(0, 50);

    out.settings = Object.assign({}, emptyState().settings, (a && a.settings) || {}, (b && b.settings) || {});
    out.updatedAt = Math.max((a && a.updatedAt) || 0, (b && b.updatedAt) || 0, Date.now());
    return out;
  }

  // ---------------- Built-in AI Agent Prompts ----------------
  const AGENT_PROMPTS = {
    antigravity: `请帮我把新提供的机械设计试题文件（PDF / Word / 扫描图 / JSON）核查、整理并导入到开源刷题仓库 ${GITHUB_REPO} 中：

1. **提取与转录**：读取我提供的新资料中的所有选择题（忽略纯主观计算/画图题），完整保留背景条件与题干并**合并为一个完整 stem**（禁止将小数或背景条件截断拆分），准确提取 A/B/C/D 选项；如有配图，清晰裁剪并保存到 \`web/assets/images/\`（命名为 \`<前缀>_q<题号>.png\`）。
2. **专业核验（重要）**：依据濮良贵《机械设计》逐题核验答案（如原卷有手写标注错误或印刷勘误，请在 \`explanation\` 中注明并给出正确结论），为每道题分配标准 \`chapter\`（必须严格从 \`docs/AI_AGENT_IMPORT_GUIDE.md\` 中的 12 个章节枚举选择）及简明中文解析。
3. **脚本校验与打包**：将新题整理为标准 JSON 文件后，运行仓库自带脚本：
   \`python scripts/import_questions.py <新题.json> --prefix <前缀>\`
   确保 0 缺答案、0 缺选项、0 缺配图，且自动完成去重标记、更新 \`web/questions.js\` 与重新打包离线单文件版。
4. **本地测试与上传**：运行本地测试验证无误后，提交到 Git 并推送至 \`main\` 分支，跟踪 GitHub Pages 自动部署工作流直至在线网址验证通过。`,

    codex: `You are working in the open-source quiz repository \`${GITHUB_REPO}\`. Read \`docs/AI_AGENT_IMPORT_GUIDE.md\` first and follow every schema rule strictly.

Task: Ingest, verify, package, and publish the new Mechanical Design multiple-choice questions I provide.
1. Extract all multiple-choice questions from the provided source files into a temporary JSON array matching the repository schema (\`source\`, \`chapter\` strictly from the 12 allowed enums, unified \`stem\` with background merged cleanly—never split decimals or sentences, \`options\`, \`answer\`, \`explanation\`, optional \`images\`).
2. Crop any referenced engineering diagrams cleanly into \`web/assets/images/\` with descriptive unique filenames.
3. Independently verify every answer using Chinese university Mechanical Design principles (濮良贵《机械设计》); flag any source typos in \`explanation\`.
4. Run \`python scripts/import_questions.py <new_questions.json> --prefix <short_prefix>\` to validate, deduplicate, merge into \`web/questions.js\`, and rebuild the standalone offline HTML bundle.
5. Verify with \`python scripts/import_questions.py --verify-only\` and confirm zero schema/image/syntax errors.
6. Commit the changes with a clear Chinese commit message, push to \`origin main\` (or open a PR if branch-protected), and report the added question count and any corrected answers.`,

    claude: `请先阅读仓库内的 \`docs/AI_AGENT_IMPORT_GUIDE.md\` 与 \`scripts/import_questions.py\`，然后帮我完成新一批机械设计选择题的核查、导入打包与推送上线：

1. **提取与配图裁剪**：从我提供的文件中提取全部选择题，背景与题干合并在同一 \`stem\` 字段内（注意不要截断小数或公式），如有示意图请裁剪至 \`web/assets/images/\`。
2. **逐题专业复核**：按《机械设计》教材逐题复核答案与选项，补全 1~2 句简明解析，并严格归类到 12 个标准章节之一（可拆分并行子任务加速）。
3. **一键导入与本地校验**：生成临时 JSON 后执行：
   \`python scripts/import_questions.py <new_questions.json> --prefix <前缀>\`
   再执行 \`python scripts/import_questions.py --verify-only\` 确认全题库校验、语法检查与离线包构建全部通过。
4. **提交并推送到 GitHub**：确认本地无误后 \`git add\` / \`git commit\` / \`git push origin main\`，触发 GitHub Pages 自动构建并反馈最终新增题数与纠错清单。`,

    deepseek: `# Role
你是机械设计题库工程化维护 Agent，负责向开源仓库 \`${GITHUB_REPO}\` 安全导入新试题。

# Workflow（请严格按顺序调用工具执行）
Step 1 [读规范]: 读取 \`docs/AI_AGENT_IMPORT_GUIDE.md\`，确认 12 个合法章节枚举与 JSON Schema。
Step 2 [提题与裁图]: 读取我提供的新试题文件，提取所有选择题。要求：
- 共用背景条件与具体问题合并在同一个 \`stem\` 内（用 \`\\n\` 分段），绝不拆分截断；
- 涉及机械简图/受力图的题目，将清晰配图保存至 \`web/assets/images/\` 并在 \`images\` 数组中引用文件名。
Step 3 [深度推理验算]: 对每道题（特别是齿轮受力、螺栓预紧/总拉力、滚动轴承派生轴向力与当量动载荷计算题）进行逐步公式验算，核对答案并写入 \`explanation\`。
Step 4 [自动化打包与校验]: 将新题保存为临时 JSON，调用命令：
\`python scripts/import_questions.py <new_questions.json> --prefix <前缀>\`
并执行 \`python scripts/import_questions.py --verify-only\`，确认返回码为 0 且无任何错误。
Step 5 [提交上线]: 执行 \`git status\` 检查无多余临时文件后，\`git commit\` 并 \`git push origin main\`，汇报新增题数、配图数与核验纠错记录。`,
  };

  // ---------------- App Runtime ----------------
  const App = {
    state: loadStateSync(),
    syncCfg: loadSyncCfgSync(),
    currentTab: 'home',
    homeGroupBy: 'source',
    lanConnected: false,
    lanBaseUrl: '',
    serverInfo: null,
    syncDebounce: null,
    gistDebounce: null,
    gistInFlight: false,
    pendingCloudSync: false,
    mutationSeq: 0,
    isComposingNote: false,
    retryTimer: null,
    questions: [],
    qById: new Map(),

    // Active Quiz Session
    session: {
      title: '',
      mode: 'practice', // 'practice' | 'recite' | 'exam'
      ids: [],
      examItems: [],    // used ONLY when mode === 'exam' (merges composite big questions)
      activeGroupSubIdx: 0,
      index: 0,
      examChoices: {},  // used for active mock exam before submit
      redoing: {},      // qid -> true when user clicks "重做本题" in practice mode
      examSubmitted: false,
      timerHandle: null,
      startTime: 0,
    },
    issueTargetQ: null,

    async init() {
      this.rebuildQuestionIndex();
      this.applySettings();
      this.populateFilterSelects();
      this.bindEvents();
      this.renderAgentPrompt('antigravity');
      this.renderAllStats();
      this.renderHomeBanks();
      this.renderCustomQList();
      await this.restoreDurableDataAndSync();
      this.registerSW();
    },

    // Merge built-in questions + user-imported synced custom questions
    rebuildQuestionIndex() {
      const merged = [...BASE_QUESTIONS];
      const customMap = this.state.customQuestions || {};
      const customEntries = Object.values(customMap)
        .filter((e) => e && e.active !== false && e.q && e.q.id)
        .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
      for (const entry of customEntries) {
        merged.push(entry.q);
      }
      this.questions = merged;
      this.qById = new Map(merged.map((q) => [q.id, q]));
    },

    registerSW() {
      if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
        navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
          .then((reg) => { reg.update().catch(() => {}); })
          .catch(() => {});
      }
    },

    async restoreDurableDataAndSync() {
      // 1. Check URL hash for portable private config link (#gist_cfg=...)
      try {
        const hash = location.hash || '';
        const m = hash.match(/gist_cfg=([A-Za-z0-9+/=_-]+)/);
        if (m) {
          const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const parsed = JSON.parse(new TextDecoder().decode(bytes));
          if (parsed && (parsed.gistToken || parsed.gistId)) {
            this.syncCfg = Object.assign({}, this.syncCfg, parsed);
            saveSyncCfg(this.syncCfg);
            history.replaceState(null, '', location.pathname + location.search);
            this.toast('已从配置链接恢复云端同步凭据！');
          }
        }
      } catch (e) {}

      // 2. Recover syncCfg and state from IndexedDB if localStorage was wiped/incomplete
      try {
        const idbCfg = await IDBStore.get(SYNC_CFG_KEY);
        if (idbCfg && typeof idbCfg === 'object') {
          let restored = false;
          for (const k of ['gistToken', 'gistId', 'gistAuto', 'davUrl', 'davUser', 'davPass', 'lanUrl']) {
            if (!this.syncCfg[k] && idbCfg[k] !== undefined && idbCfg[k] !== '') {
              this.syncCfg[k] = idbCfg[k];
              restored = true;
            }
          }
          if (restored) saveSyncCfg(this.syncCfg);
        } else if (Object.keys(this.syncCfg).length) {
          IDBStore.set(SYNC_CFG_KEY, this.syncCfg).catch(() => {});
        }

        const idbState = await IDBStore.get(STORAGE_KEY);
        if (idbState && typeof idbState === 'object') {
          this.state = mergeStates(this.state, idbState);
          this.rebuildQuestionIndex();
          this.populateFilterSelects();
          this.applySettings();
          this.renderAllStats();
          this.renderHomeBanks();
          this.renderCustomQList();
        }
      } catch (e) {}

      await this.initSyncOnLoad();
    },

    saveState(triggerSync = true) {
      this.mutationSeq++;
      this.state.updatedAt = Date.now();
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      } catch (e) {}
      IDBStore.set(STORAGE_KEY, this.state).catch(() => {});
      this.renderAllStats();
      if (triggerSync) {
        if (this.lanBaseUrl && this.lanConnected) {
          clearTimeout(this.syncDebounce);
          this.syncDebounce = setTimeout(() => this.syncWithLan(true), 700);
        }
        // IMPORTANT: Gist auto-sync NEVER gets blocked by lanBaseUrl!
        if (this.syncCfg.gistToken && this.syncCfg.gistAuto !== false) {
          this.pendingCloudSync = true;
          this.scheduleCloudSync(1800);
        }
      }
    },

    scheduleCloudSync(delayMs = 1500) {
      clearTimeout(this.gistDebounce);
      this.gistDebounce = setTimeout(() => this.syncWithGist(true, 0), delayMs);
    },

    applySettings() {
      const s = this.state.settings;
      document.documentElement.setAttribute('data-theme', s.theme || 'light');
      document.documentElement.style.setProperty('--font-scale', String(s.fontScale || 1));
      const btnTheme = document.getElementById('btn-theme');
      if (btnTheme) btnTheme.textContent = s.theme === 'dark' ? '☀️' : '🌙';
      const chkDedup = document.getElementById('chk-dedup');
      if (chkDedup) chkDedup.checked = s.dedup !== false;
      const chkAutoRem = document.getElementById('chk-auto-remove-wrong');
      if (chkAutoRem) chkAutoRem.checked = !!s.autoRemoveWrong;
    },

    toast(msg, ms = 2400) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.remove('hidden');
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
    },

    // ---------------- Helpers ----------------
    getActiveQuestions(forPaper = false) {
      if (forPaper || this.state.settings.dedup === false) return this.questions;
      return this.questions.filter((q) => !q.dupOf);
    },

    isFav(qid) {
      return !!(this.state.favorites[qid] && this.state.favorites[qid].active);
    },

    isWrong(qid) {
      return !!(this.state.wrongBook[qid] && this.state.wrongBook[qid].active);
    },

    getFavIds() {
      return this.questions.filter((q) => this.isFav(q.id)).map((q) => q.id);
    },

    getWrongIds() {
      return this.questions
        .filter((q) => this.isWrong(q.id))
        .sort((a, b) => (this.state.wrongBook[b.id]?.lastWrong || 0) - (this.state.wrongBook[a.id]?.lastWrong || 0))
        .map((q) => q.id);
    },

    // ---------------- Navigation ----------------
    switchTab(tab) {
      if (this.currentTab === 'quiz' && tab !== 'quiz') {
        this.stopTimer();
      }
      this.currentTab = tab;
      document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
      const view = document.getElementById(`view-${tab}`);
      if (view) view.classList.add('active');

      document.querySelectorAll('.nav-item, .bnav-item').forEach((b) => {
        b.classList.toggle('active', b.dataset.tab === tab);
      });

      const btnBack = document.getElementById('btn-back');
      const titleEl = document.getElementById('topbar-title');
      if (tab === 'quiz') {
        btnBack.classList.remove('hidden');
        titleEl.textContent = this.session.title || '刷题练习';
      } else {
        btnBack.classList.add('hidden');
        titleEl.textContent = '机械设计刷题';
      }

      if (tab === 'home') this.renderHomeBanks();
      if (tab === 'wrong') this.renderWrongList();
      if (tab === 'favorites') this.renderFavList();
      if (tab === 'search') this.renderSearch();
      if (tab === 'import') this.renderCustomQList();
      if (tab === 'sync') this.renderSyncPanel();
      window.scrollTo({ top: 0, behavior: 'instant' });
    },

    // ---------------- Stats & Filters ----------------
    populateFilterSelects() {
      const chapters = [...new Set([...CHAPTERS, ...this.questions.map((q) => q.chapter).filter(Boolean)])];
      const sources = [...new Set(this.questions.map((q) => q.source).filter(Boolean))];

      const fill = (id, items, label) => {
        const el = document.getElementById(id);
        if (!el) return;
        const prev = el.value;
        el.innerHTML = (label ? `<option value="">${label}</option>` : '') +
          items.map((x) => `<option value="${this.esc(x)}">${this.esc(x)}</option>`).join('');
        if (prev && items.includes(prev)) el.value = prev;
      };
      fill('wrong-filter-chapter', chapters, '全部章节');
      fill('wrong-filter-source', sources, '全部来源');
      fill('fav-filter-chapter', chapters, '全部章节');
      fill('fav-filter-source', sources, '全部来源');
      fill('search-chapter', chapters, '全部章节');
      fill('imp-chapter', CHAPTERS, null);
    },

    renderAllStats() {
      const pool = this.getActiveQuestions(false);
      let done = 0;
      let correct = 0;
      for (const q of pool) {
        const a = this.state.answered[q.id];
        if (a && a.choice) {
          done++;
          if (a.correct) correct++;
        }
      }
      const acc = done ? Math.round((correct / done) * 100) : 0;
      const wrongCount = this.getWrongIds().length;
      const favCount = this.getFavIds().length;
      const customCount = Object.values(this.state.customQuestions || {}).filter((e) => e && e.active !== false).length;

      const setTxt = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
      setTxt('stat-done', done);
      setTxt('stat-acc', done ? `${acc}%` : '0%');
      setTxt('stat-wrong', wrongCount);
      setTxt('stat-fav', favCount);
      setTxt('stat-total-side', `${pool.length} 题`);
      setTxt('stat-done-side', `${done} 题`);
      setTxt('stat-acc-side', done ? `${acc}%` : '--%');
      setTxt('badge-wrong-side', wrongCount);
      setTxt('badge-fav-side', favCount);
      setTxt('wrong-count-title', wrongCount);
      setTxt('fav-count-title', favCount);
      setTxt('custom-count-title', `已导入 ${customCount} 题`);

      const wm = document.getElementById('badge-wrong-mob');
      if (wm) { wm.textContent = wrongCount > 99 ? '99+' : wrongCount; wm.classList.toggle('hidden', wrongCount === 0); }
      const fm = document.getElementById('badge-fav-mob');
      if (fm) { fm.textContent = favCount > 99 ? '99+' : favCount; fm.classList.toggle('hidden', favCount === 0); }
    },

    renderHomeBanks() {
      const grid = document.getElementById('bank-grid');
      const groupBy = this.homeGroupBy;
      const pool = groupBy === 'source' ? this.questions : this.getActiveQuestions(false);

      const groups = new Map();
      for (const q of pool) {
        const key = groupBy === 'source' ? q.source : q.chapter;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(q);
      }

      const cards = [];
      for (const [name, list] of groups.entries()) {
        let done = 0, ok = 0, wrong = 0;
        for (const q of list) {
          const a = this.state.answered[q.id];
          if (a && a.choice) {
            done++;
            if (a.correct) ok++;
          }
          if (this.isWrong(q.id)) wrong++;
        }
        const pct = list.length ? Math.round((done / list.length) * 100) : 0;
        const acc = done ? Math.round((ok / done) * 100) : 0;
        const adaptedCnt = list.filter((q) => !!q.adaptedFrom).length;
        const aiTag = adaptedCnt === list.length && list.length > 0
          ? `<span class="tag adapted" style="font-size:0.7rem;padding:1px 6px">🤖 AI改编</span>`
          : '';
        cards.push(`
          <div class="bank-card" data-group-type="${groupBy}" data-group-name="${this.esc(name)}">
            <div class="bank-card-top">
              <div class="bank-title">${this.esc(name)} ${aiTag}</div>
              <span class="bank-badge">${list.length} 题</span>
            </div>
            <div class="mini-bar"><div class="mini-bar-fill" style="width:${pct}%"></div></div>
            <div class="bank-meta">
              <span>进度 ${done}/${list.length} (${pct}%)</span>
              <span>${done ? `正确率 ${acc}%` : '未开始'}${wrong ? ` · 错${wrong}` : ''}</span>
            </div>
          </div>
        `);
      }
      grid.innerHTML = cards.join('');
      grid.querySelectorAll('.bank-card').forEach((card) => {
        card.addEventListener('click', () => {
          const type = card.dataset.groupType;
          const name = card.dataset.groupName;
          const list = (type === 'source' ? this.questions : this.getActiveQuestions(false))
            .filter((q) => (type === 'source' ? q.source : q.chapter) === name)
            .map((q) => q.id);
          const firstTodo = list.findIndex((id) => !this.state.answered[id]?.choice);
          this.startQuiz({
            title: name,
            mode: 'practice',
            ids: list,
            startIndex: firstTodo >= 0 ? firstTodo : 0,
          });
        });
      });
    },

    // ---------------- Mock Exam Paper Builder (Composite Big Questions ONLY in Exam Mode) ----------------
    resolveImgSrc(src) {
      if (!src) return '';
      if (src.startsWith('data:') || src.startsWith('http')) return src;
      return (window.QUIZ_IMAGE_MAP && window.QUIZ_IMAGE_MAP[src]) || `./assets/images/${src}?v=${ASSET_VERSION}`;
    },

    buildMockExamPaper(targetTotal = 45, desiredBigGroups = 3) {
      // 1. Collect all composite big-question groups in exact original order
      const groupMap = new Map();
      for (const q of this.questions) {
        if (!q.groupId) continue;
        if (!groupMap.has(q.groupId)) {
          groupMap.set(q.groupId, {
            groupId: q.groupId,
            groupTopic: q.groupTopic || q.chapter || '综合大题',
            groupDedupKey: q.groupDedupKey || q.groupId,
            source: q.source,
            groupBg: q.groupBg || '',
            questions: [],
          });
        }
        groupMap.get(q.groupId).questions.push(q);
      }

      const validGroups = Array.from(groupMap.values()).filter((g) => g.questions.length >= 2);
      // Group by distinct knowledge topic
      const byTopic = new Map();
      for (const g of validGroups) {
        if (!byTopic.has(g.groupTopic)) byTopic.set(g.groupTopic, []);
        byTopic.get(g.groupTopic).push(g);
      }

      // 2. Always pick >= 2 (default 3) composite big questions from STRICTLY DIFFERENT topics
      const topicKeys = this.shuffle(Array.from(byTopic.keys()));
      const pickCount = Math.min(Math.max(2, desiredBigGroups), topicKeys.length);
      const chosenGroups = [];
      const usedDedupKeys = new Set();

      for (const topic of topicKeys) {
        if (chosenGroups.length >= pickCount) break;
        const candidates = this.shuffle(byTopic.get(topic)).filter((g) => !usedDedupKeys.has(g.groupDedupKey));
        if (!candidates.length) continue;
        const picked = candidates[0];
        usedDedupKeys.add(picked.groupDedupKey);
        chosenGroups.push(picked);
      }

      const bigSubTotal = chosenGroups.reduce((acc, g) => acc + g.questions.length, 0);

      // 3. Pick deduplicated standalone single questions (NEVER pulling orphan sub-questions from groups!)
      const standalonePool = this.getActiveQuestions(false).filter((q) => !q.groupId);
      const singleNeed = Math.max(0, targetTotal - bigSubTotal);
      const chosenSingles = this.shuffle(standalonePool).slice(0, singleNeed);

      // 4. Assemble examItems: standalone singles first, then composite big questions (sub-questions in original order)
      const examItems = [];
      const flatIds = [];
      let cursor = 1;

      for (const q of chosenSingles) {
        examItems.push({
          type: 'single',
          ids: [q.id],
          qNumStart: cursor,
          qNumEnd: cursor,
        });
        flatIds.push(q.id);
        cursor++;
      }

      chosenGroups.forEach((g, idx) => {
        const subQs = g.questions;
        const subIds = subQs.map((q) => q.id);
        // Shared images = intersection of images present across all sub-questions in the group
        let sharedImgs = Array.isArray(subQs[0].images) ? [...subQs[0].images] : [];
        for (let i = 1; i < subQs.length; i++) {
          const curImgs = Array.isArray(subQs[i].images) ? subQs[i].images : [];
          sharedImgs = sharedImgs.filter((im) => curImgs.includes(im));
        }
        const adaptedTypes = [...new Set(subQs.map((q) => q.adaptedFrom).filter(Boolean))];
        const qNumStart = cursor;
        const qNumEnd = cursor + subIds.length - 1;
        examItems.push({
          type: 'group',
          bigIndex: idx + 1,
          groupId: g.groupId,
          groupTopic: g.groupTopic,
          groupDedupKey: g.groupDedupKey,
          source: g.source,
          groupBg: g.groupBg || (subQs[0].stem || '').split('\n')[0],
          groupImages: sharedImgs,
          adaptedFrom: adaptedTypes.length ? adaptedTypes.join(' / ') : '',
          ids: subIds,
          qNumStart,
          qNumEnd,
        });
        flatIds.push(...subIds);
        cursor = qNumEnd + 1;
      });

      return {
        title: `模拟考试（${flatIds.length}题 · 含${chosenGroups.length}道大题）`,
        ids: flatIds,
        examItems,
        bigGroups: chosenGroups,
      };
    },

    startMockExam() {
      const paper = this.buildMockExamPaper(45, 3);
      if (!paper.ids.length) {
        this.toast('题库为空，无法生成模拟试卷');
        return;
      }
      const topics = paper.bigGroups.map((g) => g.groupTopic).join('、');
      this.startQuiz({
        title: paper.title,
        mode: 'exam',
        ids: paper.ids,
        examItems: paper.examItems,
      });
      this.toast(`已组卷：含 ${paper.bigGroups.length} 道不同知识点大题（${topics}）`, 3200);
    },

    // ---------------- Quiz Engine ----------------
    startQuiz({ title, mode = 'practice', ids, startIndex = 0, examItems = null, freshRedo = false, redoingMap = null }) {
      const validIds = (ids || []).filter((id) => this.qById.has(id));
      if (!validIds.length) {
        this.toast('没有可练习的题目');
        return;
      }
      this.stopTimer();

      let finalExamItems = [];
      if (mode === 'exam') {
        if (Array.isArray(examItems) && examItems.length) {
          finalExamItems = examItems;
        } else {
          finalExamItems = validIds.map((id, i) => ({
            type: 'single',
            ids: [id],
            qNumStart: i + 1,
            qNumEnd: i + 1,
          }));
        }
      }

      const redoing = {};
      if (mode === 'practice') {
        if (redoingMap && typeof redoingMap === 'object') {
          for (const id of validIds) {
            if (redoingMap[id]) redoing[id] = true;
          }
        } else if (freshRedo) {
          for (const id of validIds) {
            redoing[id] = true;
          }
        }
      }

      const maxIdx = mode === 'exam' ? finalExamItems.length - 1 : validIds.length - 1;
      this.session = {
        title,
        mode,
        ids: validIds,
        examItems: finalExamItems,
        activeGroupSubIdx: 0,
        index: Math.max(0, Math.min(startIndex, maxIdx)),
        examChoices: {},
        redoing,
        freshRedo: !!(freshRedo || (redoingMap && Object.keys(redoing).length)),
        examSubmitted: false,
        timerHandle: null,
        startTime: Date.now(),
      };
      if (mode !== 'exam') {
        try {
          localStorage.setItem(LAST_SESSION_KEY, JSON.stringify({
            title,
            mode,
            ids: validIds,
            index: this.session.index,
            freshRedo: this.session.freshRedo,
            redoing: this.session.redoing,
          }));
        } catch (e) {}
      }

      const chkRecite = document.getElementById('chk-recite-mode');
      chkRecite.checked = mode === 'recite';
      chkRecite.disabled = mode === 'exam';

      document.getElementById('btn-submit-exam').style.display = mode === 'exam' ? 'inline-flex' : 'none';
      const timerEl = document.getElementById('quiz-timer');
      if (mode === 'exam') {
        timerEl.classList.remove('hidden');
        this.startTimer();
      } else {
        timerEl.classList.add('hidden');
      }

      const bigCnt = mode === 'exam' ? finalExamItems.filter((it) => it.type === 'group').length : 0;
      const badgeMap = {
        practice: this.session.freshRedo ? '错题重练' : '刷题模式',
        recite: '背题模式',
        exam: bigCnt ? `模拟考试 · ${bigCnt}道大题` : '模拟考试',
      };
      document.getElementById('quiz-mode-badge').textContent = badgeMap[mode] || '刷题';

      this.switchTab('quiz');
      this.renderQuestion();
      this.renderSheet();
    },

    getSessionItemCount() {
      return this.session.mode === 'exam' ? this.session.examItems.length : this.session.ids.length;
    },

    currentExamItem() {
      if (this.session.mode !== 'exam') return null;
      return this.session.examItems[this.session.index] || null;
    },

    startTimer() {
      const timerEl = document.getElementById('quiz-timer');
      const tick = () => {
        const sec = Math.floor((Date.now() - this.session.startTime) / 1000);
        const m = String(Math.floor(sec / 60)).padStart(2, '0');
        const s = String(sec % 60).padStart(2, '0');
        timerEl.textContent = `⏱ ${m}:${s}`;
      };
      tick();
      this.session.timerHandle = setInterval(tick, 1000);
    },

    stopTimer() {
      if (this.session.timerHandle) {
        clearInterval(this.session.timerHandle);
        this.session.timerHandle = null;
      }
    },

    currentQuestion() {
      if (this.session.mode === 'exam') {
        const it = this.currentExamItem();
        if (!it || !it.ids || !it.ids.length) return null;
        if (it.type === 'group') {
          const subIdx = Math.max(0, Math.min(this.session.activeGroupSubIdx || 0, it.ids.length - 1));
          return this.qById.get(it.ids[subIdx]);
        }
        return this.qById.get(it.ids[0]);
      }
      return this.qById.get(this.session.ids[this.session.index]);
    },

    // Unified stem helper: guarantees background & stem are NEVER split across two boxes
    getFullStem(q) {
      if (!q) return '';
      if (q.context && !String(q.stem || '').includes(q.context)) {
        return `${q.context}\n${q.stem || ''}`.trim();
      }
      return String(q.stem || '').trim();
    },

    bindLightboxImages(container) {
      if (!container) return;
      container.querySelectorAll('img').forEach((im) => {
        im.addEventListener('click', () => {
          document.getElementById('lightbox-img').src = im.src;
          document.getElementById('lightbox').classList.remove('hidden');
        });
      });
    },

    renderCompositeExamGroup(item) {
      const idx = this.session.index;
      const totalItems = this.session.examItems.length;
      const totalSubs = this.session.ids.length;

      document.getElementById('quiz-counter').textContent = `大题 ${item.bigIndex}（第 ${item.qNumStart}~${item.qNumEnd} 题 / 共 ${totalSubs} 题）`;
      document.getElementById('quiz-progress-fill').style.width = `${(item.qNumEnd / totalSubs) * 100}%`;

      // Hide single-question elements & single-question mid-footer actions
      document.getElementById('q-meta').classList.add('hidden');
      document.getElementById('q-adapted-banner').classList.add('hidden');
      document.getElementById('q-stem').classList.add('hidden');
      document.getElementById('q-images').classList.add('hidden');
      document.getElementById('q-options').classList.add('hidden');
      document.getElementById('q-explain').classList.add('hidden');
      const midAct = document.querySelector('.quiz-mid-actions');
      if (midAct) midAct.classList.add('hidden');

      const grpBody = document.getElementById('q-group-body');
      grpBody.classList.remove('hidden');

      const sharedImgsHtml = (item.groupImages && item.groupImages.length)
        ? `<div class="q-images">${item.groupImages.map((src) => `<img src="${this.resolveImgSrc(src)}" alt="大题共用配图" loading="lazy" />`).join('')}</div>`
        : '';

      const adaptedBannerHtml = item.adaptedFrom
        ? `<div class="ai-adapted-banner">🤖 AI 改编提示：本组大题由 AI 依据原资料中的「${this.esc(item.adaptedFrom)}」改编为选择题（选项由 AI 设计），答案与解析已对照《机械设计》教材核实。</div>`
        : '';

      const subItemsHtml = item.ids.map((qid, k) => {
        const q = this.qById.get(qid);
        if (!q) return '';
        const userChoice = this.session.examChoices[qid] || null;
        const submitted = this.session.examSubmitted;
        const optKeys = Object.keys(q.options || {});
        const extraImgs = (q.images || []).filter((im) => !(item.groupImages || []).includes(im));
        const extraImgsHtml = extraImgs.length
          ? `<div class="q-images">${extraImgs.map((src) => `<img src="${this.resolveImgSrc(src)}" alt="小题配图" loading="lazy" />`).join('')}</div>`
          : '';
        const optsHtml = optKeys.map((optK) => {
          let cls = 'opt-btn';
          if (submitted) {
            cls += ' locked';
            if (optK === q.answer) cls += ' correct';
            else if (optK === userChoice && userChoice !== q.answer) cls += ' wrong';
          } else if (optK === userChoice) {
            cls += ' selected';
          }
          const optText = q.options[optK] || `选项 ${optK}（见配图）`;
          return `<button class="${cls}" data-qid="${qid}" data-subidx="${k}" data-opt="${optK}"><span class="opt-key">${optK}</span><span>${this.esc(optText)}</span></button>`;
        }).join('');

        let explainHtml = '';
        if (submitted) {
          let vTxt = '⚪ 未作答';
          let vCls = 'verdict info';
          if (userChoice === q.answer) {
            vTxt = '✅ 回答正确！';
            vCls = 'verdict ok';
          } else if (userChoice) {
            vTxt = `❌ 回答错误（你选了 ${userChoice}）`;
            vCls = 'verdict err';
          }
          explainHtml = `
            <div class="sub-q-explain">
              <div class="explain-header">
                <span class="${vCls}">${vTxt}</span>
                <span class="correct-ans">正确答案：<strong>${this.esc(q.answer)}</strong></span>
              </div>
              <div class="explain-body">${this.esc(q.explanation || '（参考教材《机械设计》对应章节知识点）')}</div>
            </div>
          `;
        }

        const fav = this.isFav(qid);
        const wrg = this.isWrong(qid);
        const subPrompt = q.subStem || q.stem;
        return `
          <div class="sub-q-item${k === this.session.activeGroupSubIdx ? ' sub-active' : ''}" data-subidx="${k}" data-qid="${qid}">
            <div class="sub-q-head">
              <span class="sub-q-num">（${k + 1}）第 ${item.qNumStart + k} 题${q.adaptedFrom && !item.adaptedFrom ? ` · 🤖 AI改编自${this.esc(q.adaptedFrom)}` : ''}</span>
              <div class="sub-q-actions">
                <button class="sub-act-btn sub-fav-btn${fav ? ' active-fav' : ''}" data-qid="${qid}" title="收藏此小题">${fav ? '★ 已收藏' : '☆ 收藏'}</button>
                <button class="sub-act-btn sub-wrg-btn${wrg ? ' active-wrong' : ''}" data-qid="${qid}" title="加入/移出错题本">${wrg ? '📕 移出错题' : '📕 错题本'}</button>
                <button class="sub-act-btn sub-iss-btn" data-qid="${qid}" title="纠错反馈">🛠 纠错</button>
              </div>
            </div>
            <div class="sub-q-stem">${this.esc(subPrompt)}</div>
            ${extraImgsHtml}
            <div class="q-options">${optsHtml}</div>
            ${explainHtml}
          </div>
        `;
      }).join('');

      grpBody.innerHTML = `
        <div class="group-header-meta">
          <span class="tag big-q">📋 综合大题 ${item.bigIndex} · 共 ${item.ids.length} 小题</span>
          <span class="tag chapter">知识点：${this.esc(item.groupTopic)}</span>
          <span class="tag source">${this.esc(item.source)}</span>
          ${item.adaptedFrom ? `<span class="tag adapted">🤖 AI改编自${this.esc(item.adaptedFrom)}</span>` : ''}
        </div>
        ${adaptedBannerHtml}
        <div class="group-bg-box">${this.esc(item.groupBg)}</div>
        ${sharedImgsHtml}
        <div class="group-sublist">${subItemsHtml}</div>
      `;

      this.bindLightboxImages(grpBody);

      grpBody.querySelectorAll('.opt-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (this.session.examSubmitted) return;
          const qid = btn.dataset.qid;
          const opt = btn.dataset.opt;
          const subIdx = Number(btn.dataset.subidx);
          this.session.examChoices[qid] = opt;
          this.session.activeGroupSubIdx = subIdx;
          // Update visual selection in-place to keep scroll smooth
          const subBox = btn.closest('.sub-q-item');
          if (subBox) {
            subBox.querySelectorAll('.opt-btn').forEach((b) => {
              b.classList.toggle('selected', b.dataset.opt === opt);
            });
          }
          grpBody.querySelectorAll('.sub-q-item').forEach((box, bi) => {
            box.classList.toggle('sub-active', bi === subIdx);
          });
          this.renderSheet();
        });
      });

      grpBody.querySelectorAll('.sub-fav-btn').forEach((btn) => {
        btn.addEventListener('click', () => this.toggleFavorite(btn.dataset.qid));
      });
      grpBody.querySelectorAll('.sub-wrg-btn').forEach((btn) => {
        btn.addEventListener('click', () => this.toggleWrongBook(btn.dataset.qid));
      });
      grpBody.querySelectorAll('.sub-iss-btn').forEach((btn) => {
        btn.addEventListener('click', () => this.openIssueModal(this.qById.get(btn.dataset.qid)));
      });

      document.getElementById('btn-prev').disabled = idx === 0;
      document.getElementById('btn-next').textContent = idx === totalItems - 1
        ? (!this.session.examSubmitted ? '交卷 →' : '完成')
        : '下一大题 →';

      this.updateSheetHighlight();
    },

    renderQuestion() {
      const isExam = this.session.mode === 'exam';
      const curItem = isExam ? this.currentExamItem() : null;

      // Composite Big-Question Card (STRICTLY Mock Exam mode only!)
      if (isExam && curItem && curItem.type === 'group') {
        this.renderCompositeExamGroup(curItem);
        return;
      }

      // Restore single-question card visibility
      const grpBody = document.getElementById('q-group-body');
      if (grpBody) {
        grpBody.classList.add('hidden');
        grpBody.innerHTML = '';
      }
      document.getElementById('q-meta').classList.remove('hidden');
      document.getElementById('q-stem').classList.remove('hidden');
      document.getElementById('q-options').classList.remove('hidden');
      const midAct = document.querySelector('.quiz-mid-actions');
      if (midAct) midAct.classList.remove('hidden');

      const q = this.currentQuestion();
      if (!q) return;

      const idx = this.session.index;
      const totalItems = this.getSessionItemCount();
      if (isExam && curItem) {
        const totalSubs = this.session.ids.length;
        document.getElementById('quiz-counter').textContent = `第 ${curItem.qNumStart} 题 / 共 ${totalSubs} 题`;
        document.getElementById('quiz-progress-fill').style.width = `${(curItem.qNumEnd / totalSubs) * 100}%`;
      } else {
        document.getElementById('quiz-counter').textContent = `${idx + 1} / ${totalItems}`;
        document.getElementById('quiz-progress-fill').style.width = `${((idx + 1) / totalItems) * 100}%`;
      }

      document.getElementById('q-source').textContent = `${q.source} · 第${q.num}题`;
      document.getElementById('q-chapter').textContent = q.chapter || '机械设计';

      // AI-adapted notice badge & banner
      const adaptedTag = document.getElementById('q-adapted-tag');
      const adaptedBanner = document.getElementById('q-adapted-banner');
      if (q.adaptedFrom) {
        if (adaptedTag) {
          adaptedTag.textContent = `🤖 AI改编自${q.adaptedFrom}`;
          adaptedTag.classList.remove('hidden');
        }
        if (adaptedBanner) {
          adaptedBanner.textContent = `🤖 AI 改编提示：本题由 AI 依据原资料中的「${q.adaptedFrom}」改编为选择题（选项由 AI 设计），答案与解析已对照《机械设计》教材核实。`;
          adaptedBanner.classList.remove('hidden');
        }
      } else {
        if (adaptedTag) adaptedTag.classList.add('hidden');
        if (adaptedBanner) adaptedBanner.classList.add('hidden');
      }

      const isRecite = this.session.mode === 'recite';
      const isRedoing = !!this.session.redoing[q.id];

      const wb = this.state.wrongBook[q.id];
      const wrongBadge = document.getElementById('q-wrong-cnt');
      if (wb && wb.active && wb.count > 0 && !isRedoing) {
        wrongBadge.textContent = `已错 ${wb.count} 次`;
        wrongBadge.classList.remove('hidden');
      } else {
        wrongBadge.classList.add('hidden');
      }

      // Unified single stem block (never split!)
      document.getElementById('q-stem').textContent = this.getFullStem(q);

      // Images (supports relative filenames AND embedded data:image/... URIs from custom imports)
      const imgWrap = document.getElementById('q-images');
      if (q.images && q.images.length) {
        imgWrap.innerHTML = q.images
          .map((src) => `<img src="${this.resolveImgSrc(src)}" alt="题目配图" loading="lazy" />`)
          .join('');
        this.bindLightboxImages(imgWrap);
        imgWrap.classList.remove('hidden');
      } else {
        imgWrap.innerHTML = '';
        imgWrap.classList.add('hidden');
      }

      // Determine user choice & reveal state — unified with synced this.state.answered!
      let userChoice = null;
      if (isExam) {
        userChoice = this.session.examChoices[q.id] || null;
      } else if (!isRedoing) {
        userChoice = this.state.answered[q.id]?.choice || null;
      }
      const showResult = isRecite || (isExam ? this.session.examSubmitted : !!userChoice);

      // Show "重做本题" button when viewing a previously answered question in practice mode
      const redoBtn = document.getElementById('btn-redo-q');
      if (redoBtn) {
        redoBtn.classList.toggle('hidden', isExam || isRecite || !userChoice);
      }

      // Options
      const optsEl = document.getElementById('q-options');
      const optKeys = Object.keys(q.options || {});
      optsEl.innerHTML = optKeys
        .map((k) => {
          let cls = 'opt-btn';
          if (showResult) {
            cls += ' locked';
            if (k === q.answer) cls += ' correct';
            else if (k === userChoice && userChoice !== q.answer) cls += ' wrong';
          } else if (k === userChoice) {
            cls += ' selected';
          }
          const optText = q.options[k] || `选项 ${k}（见配图）`;
          return `<button class="${cls}" data-opt="${k}"><span class="opt-key">${k}</span><span>${this.esc(optText)}</span></button>`;
        })
        .join('');

      optsEl.querySelectorAll('.opt-btn').forEach((btn) => {
        btn.addEventListener('click', () => this.chooseOption(btn.dataset.opt));
      });

      // Explanation & Note
      const expEl = document.getElementById('q-explain');
      if (showResult) {
        const verdictEl = document.getElementById('explain-verdict');
        if (isRecite && !userChoice) {
          verdictEl.textContent = '📖 背题模式';
          verdictEl.className = 'verdict info';
        } else if (userChoice === q.answer) {
          verdictEl.textContent = '✅ 回答正确！';
          verdictEl.className = 'verdict ok';
        } else if (userChoice) {
          verdictEl.textContent = `❌ 回答错误（你选了 ${userChoice}）`;
          verdictEl.className = 'verdict err';
        } else {
          verdictEl.textContent = '⚪ 未作答';
          verdictEl.className = 'verdict info';
        }
        document.getElementById('explain-ans').textContent = q.answer || '略';
        document.getElementById('explain-body').textContent = q.explanation || '（参考教材《机械设计》对应章节知识点）';
        const noteEl = document.getElementById('q-note-input');
        const isEditingSameNote = document.activeElement === noteEl && noteEl.dataset.qid === q.id;
        noteEl.dataset.qid = q.id;
        if (!isEditingSameNote) {
          noteEl.value = this.state.notes[q.id]?.text || '';
          document.getElementById('note-saved-tip').classList.add('hidden');
        }
        expEl.classList.remove('hidden');
      } else {
        expEl.classList.add('hidden');
      }

      // Action button states
      const fav = this.isFav(q.id);
      const favBtn = document.getElementById('btn-fav-toggle');
      favBtn.classList.toggle('active-fav', fav);
      document.getElementById('fav-star').textContent = fav ? '★' : '☆';
      document.getElementById('fav-text').textContent = fav ? '已收藏' : '收藏';

      const wrg = this.isWrong(q.id);
      const wrgBtn = document.getElementById('btn-wrong-toggle');
      wrgBtn.classList.toggle('active-wrong', wrg);
      document.getElementById('wrong-text').textContent = wrg ? '移出错题' : '加错题本';

      document.getElementById('btn-prev').disabled = idx === 0;
      const nextIsGroup = isExam && this.session.examItems[idx + 1]?.type === 'group';
      document.getElementById('btn-next').textContent = idx === totalItems - 1
        ? (isExam && !this.session.examSubmitted ? '交卷 →' : '完成')
        : (nextIsGroup ? '进入大题 →' : '下一题 →');

      if (!isExam) {
        try {
          const last = JSON.parse(localStorage.getItem(LAST_SESSION_KEY) || '{}');
          if (last.ids) {
            last.index = idx;
            last.redoing = this.session.redoing;
            localStorage.setItem(LAST_SESSION_KEY, JSON.stringify(last));
          }
        } catch (e) {}
      }

      this.updateSheetHighlight();
    },

    chooseOption(choice) {
      if (this.session.mode === 'exam') {
        if (this.session.examSubmitted) return;
        const curItem = this.currentExamItem();
        if (!curItem) return;
        if (curItem.type === 'group') {
          const subIdx = Math.max(0, Math.min(this.session.activeGroupSubIdx || 0, curItem.ids.length - 1));
          const qid = curItem.ids[subIdx];
          const q = this.qById.get(qid);
          if (!q || !q.options || !q.options[choice]) return;
          this.session.examChoices[qid] = choice;
          if (subIdx < curItem.ids.length - 1) {
            this.session.activeGroupSubIdx = subIdx + 1;
          }
          this.renderQuestion();
          this.renderSheet();
          return;
        }
        const q = this.currentQuestion();
        if (!q || !q.options || !q.options[choice]) return;
        this.session.examChoices[q.id] = choice;
        this.renderQuestion();
        this.renderSheet();
        return;
      }

      const q = this.currentQuestion();
      if (!q || !q.options || !q.options[choice]) return;

      if (this.session.mode === 'recite') return;
      const alreadyAnswered = !this.session.redoing[q.id] && !!this.state.answered[q.id]?.choice;
      if (alreadyAnswered) return;

      delete this.session.redoing[q.id];
      const isCorrect = choice === q.answer;
      const now = Date.now();

      this.state.answered[q.id] = { choice, correct: isCorrect, updatedAt: now };

      if (!isCorrect) {
        const prev = this.state.wrongBook[q.id] || { count: 0 };
        this.state.wrongBook[q.id] = {
          active: true,
          count: (prev.count || 0) + 1,
          lastWrong: now,
          updatedAt: now,
        };
      } else if (this.state.settings.autoRemoveWrong && this.isWrong(q.id)) {
        this.state.wrongBook[q.id].active = false;
        this.state.wrongBook[q.id].updatedAt = now;
        this.toast('答对了！已自动移出错题本 🎉');
      }

      this.saveState(true);
      this.renderQuestion();
      this.renderSheet();
    },

    submitExam() {
      if (this.session.examSubmitted) return;
      this.stopTimer();
      this.session.examSubmitted = true;

      let ok = 0;
      const wrongIds = [];
      const now = Date.now();
      for (const id of this.session.ids) {
        const q = this.qById.get(id);
        const ch = this.session.examChoices[id];
        const isOk = ch === q.answer;
        if (isOk) {
          ok++;
        } else {
          wrongIds.push(id);
          const prev = this.state.wrongBook[id] || { count: 0 };
          this.state.wrongBook[id] = {
            active: true,
            count: (prev.count || 0) + 1,
            lastWrong: now,
            updatedAt: now,
          };
        }
        if (ch) {
          this.state.answered[id] = { choice: ch, correct: isOk, updatedAt: now };
        }
      }

      const total = this.session.ids.length;
      const score = Math.round((ok / total) * 100);
      const duration = Math.floor((now - this.session.startTime) / 1000);
      this.state.examHistory.unshift({
        id: `exam_${now}`,
        title: this.session.title,
        score,
        ok,
        total,
        date: now,
        duration,
      });
      this.saveState(true);

      document.getElementById('exam-score-big').textContent = `${score} 分`;
      document.getElementById('exam-stats-row').innerHTML = `
        <span>✅ 答对 <strong>${ok}</strong> 题</span>
        <span>❌ 答错/未答 <strong>${total - ok}</strong> 题</span>
        <span>⏱ 用时 <strong>${Math.floor(duration / 60)}分${duration % 60}秒</strong></span>
      `;
      document.getElementById('exam-msg').textContent = wrongIds.length
        ? `本次错题（${wrongIds.length} 题）已自动加入同步错题本！`
        : '满分通关，机械设计稳了！';
      document.getElementById('btn-review-exam-wrong').style.display = wrongIds.length ? 'inline-flex' : 'none';
      document.getElementById('btn-review-exam-wrong').onclick = () => {
        document.getElementById('exam-modal').classList.add('hidden');
        this.startQuiz({ title: '本次模考错题复盘', mode: 'recite', ids: wrongIds });
      };
      document.getElementById('exam-modal').classList.remove('hidden');
      document.getElementById('btn-submit-exam').style.display = 'none';
      this.renderQuestion();
      this.renderSheet();
    },

    // Unified Answer Sheet: syncs answered status across ALL devices!
    // In Mock Exam mode, renders standalone cells + grouped composite big-question cards.
    renderSheet() {
      const grid = document.getElementById('sheet-grid');
      if (!grid) return;
      const isExam = this.session.mode === 'exam';

      if (isExam) {
        const htmlParts = [];
        let addedGroupHeader = false;
        const hasGroups = this.session.examItems.some((it) => it.type === 'group');
        const hasSingles = this.session.examItems.some((it) => it.type === 'single');
        if (hasSingles && hasGroups) {
          htmlParts.push('<div class="sheet-section-title">一、单项选择</div>');
        }

        this.session.examItems.forEach((it, i) => {
          if (it.type === 'group') {
            if (!addedGroupHeader) {
              htmlParts.push('<div class="sheet-section-title">二、综合大题（合并同题干与配图）</div>');
              addedGroupHeader = true;
            }
            const answeredCnt = it.ids.filter((id) => !!this.session.examChoices[id]).length;
            const okCnt = it.ids.filter((id) => {
              const q = this.qById.get(id);
              return q && this.session.examChoices[id] === q.answer;
            }).length;
            let cls = 'sheet-group-cell';
            if (i === this.session.index) cls += ' cur';
            if (this.session.examSubmitted) {
              cls += okCnt === it.ids.length ? ' ok' : ' err';
            } else if (answeredCnt === it.ids.length) {
              cls += ' answered';
            }
            const dots = it.ids.map((id, k) => {
              const q = this.qById.get(id);
              const ch = this.session.examChoices[id];
              let dCls = 'sheet-sub-dot';
              if (this.session.examSubmitted) {
                dCls += q && ch === q.answer ? ' ok' : ' err';
              } else if (ch) {
                dCls += ' answered';
              }
              return `<span class="${dCls}">${it.qNumStart + k}</span>`;
            }).join('');
            const progLabel = this.session.examSubmitted
              ? `对 ${okCnt}/${it.ids.length}`
              : `${answeredCnt}/${it.ids.length}`;
            htmlParts.push(`
              <button class="${cls}" data-idx="${i}">
                <div class="sheet-group-top">
                  <span>📋 大题${it.bigIndex} · ${this.esc(it.groupTopic)}</span>
                  <span>${progLabel}</span>
                </div>
                <div class="sheet-group-dots">${dots}</div>
              </button>
            `);
          } else {
            const id = it.ids[0];
            const q = this.qById.get(id);
            if (!q) return;
            let cls = 'sheet-cell';
            if (i === this.session.index) cls += ' cur';
            if (this.isFav(id)) cls += ' fav';
            const ch = this.session.examChoices[id];
            if (ch) {
              if (!this.session.examSubmitted) cls += ' answered';
              else cls += ch === q.answer ? ' ok' : ' err';
            }
            htmlParts.push(`<button class="${cls}" data-idx="${i}">${it.qNumStart}</button>`);
          }
        });

        grid.innerHTML = htmlParts.join('');
        grid.querySelectorAll('.sheet-cell, .sheet-group-cell').forEach((cell) => {
          cell.addEventListener('click', () => {
            this.session.index = Number(cell.dataset.idx);
            this.session.activeGroupSubIdx = 0;
            this.renderQuestion();
            document.getElementById('sheet-panel').classList.remove('open');
            window.scrollTo({ top: 0, behavior: 'smooth' });
          });
        });
        return;
      }

      grid.innerHTML = this.session.ids
        .map((id, i) => {
          const q = this.qById.get(id);
          if (!q) return '';
          let cls = 'sheet-cell';
          if (i === this.session.index) cls += ' cur';
          if (this.isFav(id)) cls += ' fav';
          const ansRec = !this.session.redoing[id] ? this.state.answered[id] : null;
          if (ansRec && ansRec.choice) {
            cls += ansRec.correct ? ' ok' : ' err';
          }
          return `<button class="${cls}" data-idx="${i}">${i + 1}</button>`;
        })
        .join('');
      grid.querySelectorAll('.sheet-cell').forEach((cell) => {
        cell.addEventListener('click', () => {
          this.session.index = Number(cell.dataset.idx);
          this.renderQuestion();
          document.getElementById('sheet-panel').classList.remove('open');
        });
      });
    },

    updateSheetHighlight() {
      const cells = document.querySelectorAll('#sheet-grid .sheet-cell, #sheet-grid .sheet-group-cell');
      cells.forEach((c) => {
        const idx = Number(c.dataset.idx);
        c.classList.toggle('cur', idx === this.session.index);
        if (this.session.mode !== 'exam') {
          const id = this.session.ids[idx];
          c.classList.toggle('fav', this.isFav(id));
        } else {
          const it = this.session.examItems[idx];
          if (it && it.type === 'single') {
            c.classList.toggle('fav', this.isFav(it.ids[0]));
          }
        }
      });
    },

    toggleFavorite(qid) {
      const cur = this.isFav(qid);
      this.state.favorites[qid] = { active: !cur, updatedAt: Date.now() };
      this.saveState(true);
      this.toast(!cur ? '⭐ 已加入收藏夹' : '已取消收藏');
      if (this.currentTab === 'quiz') this.renderQuestion();
      else if (this.currentTab === 'favorites') this.renderFavList();
    },

    toggleWrongBook(qid) {
      const cur = this.isWrong(qid);
      const prev = this.state.wrongBook[qid] || { count: 0 };
      const now = Date.now();
      this.state.wrongBook[qid] = {
        active: !cur,
        count: !cur ? Math.max(1, prev.count || 0) : prev.count || 0,
        lastWrong: !cur ? now : prev.lastWrong || now,
        updatedAt: now,
      };
      this.saveState(true);
      this.toast(!cur ? '📕 已加入错题本' : '已移出错题本');
      if (this.currentTab === 'quiz') this.renderQuestion();
      else if (this.currentTab === 'wrong') this.renderWrongList();
    },

    // ---------------- Question Error Reporting (GitHub Issue) ----------------
    openIssueModal(targetQ = null) {
      const q = targetQ || this.currentQuestion();
      if (!q) return;
      this.issueTargetQ = q;
      const preview = `[${q.id}] ${q.source} · 第${q.num}题（${q.chapter}）${q.adaptedFrom ? ` [AI改编自${q.adaptedFrom}]` : ''}\n当前答案：${q.answer}\n${this.getFullStem(q)}`;
      document.getElementById('issue-q-preview').textContent = preview;
      document.getElementById('issue-type').value = '答案有误';
      document.getElementById('issue-suggest-ans').value = '';
      document.getElementById('issue-reason').value = '';
      const stEl = document.getElementById('issue-status-msg');
      stEl.textContent = '';
      stEl.className = 'sync-status-msg';
      document.getElementById('issue-modal').classList.remove('hidden');
    },

    async submitIssueReport() {
      const q = this.issueTargetQ || this.currentQuestion();
      if (!q) return;
      const type = document.getElementById('issue-type').value;
      const suggest = document.getElementById('issue-suggest-ans').value;
      const reason = document.getElementById('issue-reason').value.trim();
      const stEl = document.getElementById('issue-status-msg');

      if (!reason) {
        stEl.textContent = '请先填写问题描述与纠错原因！';
        stEl.className = 'sync-status-msg err';
        return;
      }

      const optsText = Object.entries(q.options || {})
        .map(([k, v]) => `- **${k}**. ${v}`)
        .join('\n');
      const title = `[题目纠错] ${q.source} 第${q.num}题 (${q.id}) - ${type}`;
      const body = [
        `### 题目信息`,
        `- **题目 ID**：\`${q.id}\``,
        `- **来源**：${q.source} · 第 ${q.num} 题`,
        `- **章节**：${q.chapter}`,
        q.adaptedFrom ? `- **AI 改编原题型**：${q.adaptedFrom}` : null,
        `- **当前系统答案**：\`${q.answer}\``,
        `- **问题类型**：${type}`,
        suggest ? `- **建议正确答案**：\`${suggest}\`` : null,
        ``,
        `### 原题内容`,
        this.getFullStem(q),
        ``,
        optsText,
        ``,
        `### 当前解析`,
        q.explanation || '（无）',
        ``,
        `### 问题描述与纠错原因`,
        reason,
      ]
        .filter((x) => x !== null)
        .join('\n');

      const fallbackUrl =
        `https://github.com/${GITHUB_REPO}/issues/new?title=${encodeURIComponent(title)}` +
        `&body=${encodeURIComponent(body)}&labels=${encodeURIComponent('question-fix')}`;

      const token = (this.syncCfg.gistToken || '').trim();
      const btn = document.getElementById('btn-submit-issue');
      btn.disabled = true;

      if (token) {
        stEl.textContent = '正在通过 GitHub API 自动提交 Issue...';
        stEl.className = 'sync-status-msg';
        try {
          const resp = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/issues`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              Accept: 'application/vnd.github+json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ title, body, labels: ['question-fix'] }),
          });
          if (resp.ok) {
            const issue = await resp.json();
            stEl.innerHTML = `✅ 已自动提交到 GitHub Issue <a href="${issue.html_url}" target="_blank" rel="noopener">#${issue.number}</a>！感谢纠错反馈。`;
            stEl.className = 'sync-status-msg ok';
            this.toast(`纠错 Issue #${issue.number} 已自动提交！`);
            btn.disabled = false;
            return;
          }
          // Token lacks public_repo scope -> graceful fallback
          stEl.innerHTML = `当前同步 Token 缺少 <code>public_repo</code> 权限，已为您打开预填好的 GitHub Issue 页面：<a href="${fallbackUrl}" target="_blank" rel="noopener">点此提交 Issue</a>（给 Token 勾选 public_repo 即可免跳转自动提 Issue）。`;
          stEl.className = 'sync-status-msg ok';
          window.open(fallbackUrl, '_blank', 'noopener');
          btn.disabled = false;
          return;
        } catch (err) {
          stEl.innerHTML = `直连提交失败（${this.esc(err.message)}），已打开预填提交页：<a href="${fallbackUrl}" target="_blank" rel="noopener">点此提交 Issue</a>`;
          stEl.className = 'sync-status-msg err';
          window.open(fallbackUrl, '_blank', 'noopener');
          btn.disabled = false;
          return;
        }
      }

      stEl.innerHTML = `未配置 GitHub Token，已为您预填好纠错内容并打开 GitHub 页面：<a href="${fallbackUrl}" target="_blank" rel="noopener">点此提交 Issue</a>`;
      stEl.className = 'sync-status-msg ok';
      window.open(fallbackUrl, '_blank', 'noopener');
      btn.disabled = false;
    },

    // ---------------- Question Import (Single + Batch JSON + AI Prompts) ----------------
    async readCompressedImageFile(file) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('图片读取失败'));
        reader.onload = () => {
          const img = new Image();
          img.onerror = () => reject(new Error('图片解码失败'));
          img.onload = () => {
            const maxW = 760;
            let w = img.width, h = img.height;
            if (w > maxW) {
              h = Math.round((h * maxW) / w);
              w = maxW;
            }
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            resolve(canvas.toDataURL('image/jpeg', 0.8));
          };
          img.src = reader.result;
        };
        reader.readAsDataURL(file);
      });
    },

    normalizeImportedQuestion(raw, idxOffset = 0) {
      const stemBase = String(raw.stem || '').trim();
      const ctx = String(raw.context || '').trim();
      const stem = ctx && !stemBase.includes(ctx) ? `${ctx}\n${stemBase}` : stemBase;
      if (!stem) throw new Error('题干不能为空');

      const opts = {};
      const srcOpts = raw.options || {};
      for (const k of ['A', 'B', 'C', 'D']) {
        if (srcOpts[k] !== undefined && String(srcOpts[k]).trim() !== '') {
          opts[k] = String(srcOpts[k]).trim();
        }
      }
      if (Object.keys(opts).length < 2) throw new Error('至少需要填写 2 个有效选项');

      const ans = String(raw.answer || '').trim().toUpperCase();
      if (!opts[ans]) throw new Error(`正确答案 "${ans}" 不在已填写的选项中`);

      const chapter = CHAPTERS.includes(raw.chapter) ? raw.chapter : '总论与疲劳强度';
      const source = String(raw.source || '自定义导入题库').trim() || '自定义导入题库';
      const id = raw.id && String(raw.id).startsWith('custom_')
        ? String(raw.id)
        : `custom_${Date.now().toString(36)}_${idxOffset}_${Math.random().toString(36).slice(2, 6)}`;
      const existingInSource = this.questions.filter((q) => q.source === source).length;
      const num = Number(raw.num) || existingInSource + 1 + idxOffset;

      const qObj = {
        id,
        num,
        source,
        chapter,
        stem,
        options: opts,
        answer: ans,
        explanation: String(raw.explanation || '').trim() || `参考答案：${ans}（${opts[ans]}）。`,
      };
      if (Array.isArray(raw.images) && raw.images.length) {
        qObj.images = raw.images.filter(Boolean);
      }
      return qObj;
    },

    async addSingleImportedQuestion() {
      const msgEl = document.getElementById('imp-single-msg');
      try {
        const fileInput = document.getElementById('imp-image');
        const images = [];
        if (fileInput.files && fileInput.files[0]) {
          images.push(await this.readCompressedImageFile(fileInput.files[0]));
        }
        const raw = {
          source: document.getElementById('imp-source').value,
          chapter: document.getElementById('imp-chapter').value,
          stem: document.getElementById('imp-stem').value,
          options: {
            A: document.getElementById('imp-opt-a').value,
            B: document.getElementById('imp-opt-b').value,
            C: document.getElementById('imp-opt-c').value,
            D: document.getElementById('imp-opt-d').value,
          },
          answer: document.getElementById('imp-answer').value,
          explanation: document.getElementById('imp-explain').value,
          images,
        };
        const q = this.normalizeImportedQuestion(raw, 0);
        this.state.customQuestions[q.id] = { active: true, q, updatedAt: Date.now() };
        this.rebuildQuestionIndex();
        this.populateFilterSelects();
        this.saveState(true);
        this.renderCustomQList();

        // Reset form fields except source/chapter
        ['imp-stem', 'imp-opt-a', 'imp-opt-b', 'imp-opt-c', 'imp-opt-d', 'imp-explain'].forEach((id) => {
          document.getElementById(id).value = '';
        });
        fileInput.value = '';

        msgEl.textContent = `✅ 已成功添加题目（${q.source} · 第${q.num}题），已纳入题库并触发同步！`;
        msgEl.className = 'sync-status-msg ok';
        this.toast('新题目已导入题库！');
      } catch (err) {
        msgEl.textContent = `❌ 添加失败：${err.message}`;
        msgEl.className = 'sync-status-msg err';
      }
    },

    importBatchJson(text) {
      const msgEl = document.getElementById('imp-batch-msg');
      try {
        const parsed = JSON.parse(text);
        const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.questions) ? parsed.questions : [parsed]);
        if (!arr.length) throw new Error('JSON 中没有题目');

        const existingStems = new Set(this.questions.map((q) => q.stem.replace(/\s+/g, '')));
        let added = 0;
        let skipped = 0;
        const now = Date.now();
        arr.forEach((item, idx) => {
          const q = this.normalizeImportedQuestion(item, idx);
          const norm = q.stem.replace(/\s+/g, '');
          if (existingStems.has(norm)) {
            skipped++;
            return;
          }
          existingStems.add(norm);
          this.state.customQuestions[q.id] = { active: true, q, updatedAt: now + idx };
          added++;
        });

        this.rebuildQuestionIndex();
        this.populateFilterSelects();
        this.saveState(true);
        this.renderCustomQList();
        msgEl.textContent = `✅ 批量导入完成：新增 ${added} 题${skipped ? `，跳过重复 ${skipped} 题` : ''}！`;
        msgEl.className = 'sync-status-msg ok';
        this.toast(`成功导入 ${added} 道新题！`);
      } catch (err) {
        msgEl.textContent = `❌ JSON 校验失败：${err.message}`;
        msgEl.className = 'sync-status-msg err';
      }
    },

    renderCustomQList() {
      const box = document.getElementById('custom-q-list');
      if (!box) return;
      const items = Object.values(this.state.customQuestions || {})
        .filter((e) => e && e.active !== false && e.q)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (!items.length) {
        box.innerHTML = '<div class="muted small">暂未手动导入自定义题目。</div>';
        return;
      }
      box.innerHTML = items
        .slice(0, 50)
        .map((e) => `
          <div class="custom-q-row">
            <span><strong>[${this.esc(e.q.chapter)}]</strong> ${this.esc(e.q.stem.slice(0, 48))}</span>
            <button class="btn-sm ghost btn-del-custom" data-qid="${e.q.id}">删除</button>
          </div>
        `)
        .join('');
      box.querySelectorAll('.btn-del-custom').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.dataset.qid;
          if (this.state.customQuestions[id]) {
            this.state.customQuestions[id].active = false;
            this.state.customQuestions[id].updatedAt = Date.now();
            this.rebuildQuestionIndex();
            this.populateFilterSelects();
            this.saveState(true);
            this.renderCustomQList();
            this.toast('已删除自定义题目');
          }
        });
      });
    },

    renderAgentPrompt(agentKey) {
      const area = document.getElementById('agent-prompt-preview');
      if (area) area.value = AGENT_PROMPTS[agentKey] || AGENT_PROMPTS.antigravity;
    },

    // ---------------- Lists: Wrong, Favorites, Search ----------------
    renderQuestionList(containerId, ids, modeType) {
      const container = document.getElementById(containerId);
      if (!ids.length) {
        const emptyMsg = {
          wrong: '🎉 错题本目前为空！刷题答错的题目会自动收录到这里。',
          fav: '⭐ 收藏夹为空。刷题时点击「收藏」或按 F 键即可收藏高频考点。',
          search: '未找到匹配的题目，换个关键词试试？',
        };
        container.innerHTML = `<div class="empty-state">${emptyMsg[modeType] || '暂无题目'}</div>`;
        return;
      }
      container.innerHTML = ids
        .slice(0, 200)
        .map((id, idx) => {
          const q = this.qById.get(id);
          if (!q) return '';
          const wb = this.state.wrongBook[id];
          const note = this.state.notes[id]?.text;
          return `
            <div class="q-list-item" data-idx="${idx}" data-qid="${q.id}">
              <div class="q-list-head">
                <div>
                  <span class="tag chapter">${this.esc(q.chapter)}</span>
                  <span class="tag source">${this.esc(q.source)} #${q.num}</span>
                  ${q.adaptedFrom ? `<span class="tag adapted">🤖 AI改编自${this.esc(q.adaptedFrom)}</span>` : ''}
                  ${wb && wb.active ? `<span class="tag wrong-cnt">错 ${wb.count || 1} 次</span>` : ''}
                </div>
                <div>
                  ${modeType === 'wrong' ? `<button class="btn-sm ghost btn-del-wrong" data-qid="${q.id}">移出</button>` : ''}
                  ${modeType === 'fav' ? `<button class="btn-sm ghost btn-del-fav" data-qid="${q.id}">取消收藏</button>` : ''}
                </div>
              </div>
              <div class="q-list-stem">${this.esc(this.getFullStem(q))}</div>
              <div class="q-list-foot">
                <span>答案：<strong>${this.esc(q.answer)}</strong>${q.images?.length ? ' · 🖼含配图' : ''}</span>
                <span>${note ? `📝 ${this.esc(note.slice(0, 24))}` : '点击进入练习 →'}</span>
              </div>
            </div>
          `;
        })
        .join('');

      container.querySelectorAll('.btn-del-wrong').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          this.toggleWrongBook(b.dataset.qid);
        });
      });
      container.querySelectorAll('.btn-del-fav').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          this.toggleFavorite(b.dataset.qid);
        });
      });
      container.querySelectorAll('.q-list-item').forEach((item) => {
        item.addEventListener('click', () => {
          const startIndex = Number(item.dataset.idx);
          const titleMap = { wrong: '错题本复习', fav: '收藏夹复习', search: '搜索结果练习' };
          this.startQuiz({
            title: titleMap[modeType] || '刷题',
            mode: modeType === 'search' ? 'recite' : 'practice',
            ids,
            startIndex,
          });
        });
      });
    },

    getFilteredWrongIds() {
      const ch = document.getElementById('wrong-filter-chapter').value;
      const src = document.getElementById('wrong-filter-source').value;
      return this.getWrongIds().filter((id) => {
        const q = this.qById.get(id);
        return q && (!ch || q.chapter === ch) && (!src || q.source === src);
      });
    },

    renderWrongList() {
      this.renderQuestionList('wrong-list', this.getFilteredWrongIds(), 'wrong');
    },

    getFilteredFavIds() {
      const ch = document.getElementById('fav-filter-chapter').value;
      const src = document.getElementById('fav-filter-source').value;
      return this.getFavIds().filter((id) => {
        const q = this.qById.get(id);
        return q && (!ch || q.chapter === ch) && (!src || q.source === src);
      });
    },

    renderFavList() {
      this.renderQuestionList('fav-list', this.getFilteredFavIds(), 'fav');
    },

    renderSearch() {
      const kw = (document.getElementById('search-input').value || '').trim().toLowerCase();
      const ch = document.getElementById('search-chapter').value;
      const pool = this.getActiveQuestions(false);
      const matched = pool.filter((q) => {
        if (ch && q.chapter !== ch) return false;
        if (!kw) return true;
        const hay = [
          this.getFullStem(q),
          q.explanation || '',
          q.source || '',
          ...Object.values(q.options || {}),
          this.state.notes[q.id]?.text || '',
        ]
          .join(' ')
          .toLowerCase();
        return kw.split(/\s+/).every((part) => hay.includes(part));
      });
      document.getElementById('search-count').textContent = kw || ch
        ? `共找到 ${matched.length} 道相关题目${matched.length > 200 ? '（仅展示前200题）' : ''}`
        : `当前题库共 ${pool.length} 题（输入关键词开始检索）`;
      this.renderQuestionList('search-list', matched.map((q) => q.id), 'search');
    },

    // ---------------- Multi-Device Sync Engine (Network-Switch Resilient!) ----------------
    setSyncBadge(status, label) {
      const dot = document.getElementById('sync-dot');
      const lbl = document.getElementById('sync-label');
      dot.className = 'sync-dot ' + (status || '');
      lbl.textContent = label;
    },

    refreshActiveViewAfterSync() {
      this.rebuildQuestionIndex();
      this.populateFilterSelects();
      this.renderAllStats();
      if (this.currentTab === 'home') this.renderHomeBanks();
      if (this.currentTab === 'quiz') {
        const noteEl = document.getElementById('q-note-input');
        const editingNote = document.activeElement === noteEl;
        if (!editingNote) {
          this.renderQuestion();
        }
        this.renderSheet();
      }
      if (this.currentTab === 'wrong') this.renderWrongList();
      if (this.currentTab === 'favorites') this.renderFavList();
      if (this.currentTab === 'import') this.renderCustomQList();
    },

    populateSyncInputs() {
      if (this.syncCfg.lanUrl) document.getElementById('lan-server-url').value = this.syncCfg.lanUrl;
      if (this.syncCfg.gistToken) document.getElementById('gist-token').value = this.syncCfg.gistToken;
      if (this.syncCfg.gistId) document.getElementById('gist-id').value = this.syncCfg.gistId;
      const chkAuto = document.getElementById('chk-gist-auto');
      if (chkAuto) chkAuto.checked = this.syncCfg.gistAuto !== false;
      if (this.syncCfg.davUrl) document.getElementById('dav-url').value = this.syncCfg.davUrl;
      if (this.syncCfg.davUser) document.getElementById('dav-user').value = this.syncCfg.davUser;
      if (this.syncCfg.davPass) document.getElementById('dav-pass').value = this.syncCfg.davPass;
    },

    async initSyncOnLoad() {
      this.populateSyncInputs();

      const isLocalHost = /^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname);
      if (location.protocol.startsWith('http') && isLocalHost) {
        try {
          const resp = await fetch(`${location.origin}/api/info`, { cache: 'no-store' });
          if (resp.ok) {
            const info = await resp.json();
            if (info.ok) {
              this.lanBaseUrl = location.origin;
              this.lanConnected = true;
              this.serverInfo = info;
              document.getElementById('lan-server-url').value = info.primaryUrl || location.origin;
              // Restore Gist cfg from local server disk if browser lost localStorage across IP changes!
              try {
                const cfgResp = await fetch(`${location.origin}/api/cfg`, { cache: 'no-store' });
                if (cfgResp.ok) {
                  const cfgData = await cfgResp.json();
                  if (cfgData.ok && cfgData.cfg) {
                    const mergedCfg = Object.assign({}, cfgData.cfg, this.syncCfg);
                    this.syncCfg = mergedCfg;
                    saveSyncCfg(this.syncCfg);
                    this.populateSyncInputs();
                  }
                }
              } catch (e) {}
              await this.syncWithLan(true);
            }
          }
        } catch (e) {}
      }

      if (this.syncCfg.gistToken && this.syncCfg.gistAuto !== false) {
        await this.syncWithGist(true, 0);
      } else if (!this.lanConnected) {
        this.setSyncBadge('', location.protocol === 'https:' ? '在线/本地' : '离线本地');
      }

      // Network switch & app resume automatic re-sync listeners!
      const onNetworkOrResume = () => {
        if (this.syncCfg.gistToken && this.syncCfg.gistAuto !== false) {
          if (navigator.onLine !== false) {
            this.scheduleCloudSync(1200);
          }
        }
      };
      window.addEventListener('online', onNetworkOrResume);
      window.addEventListener('focus', () => {
        if (this.pendingCloudSync || (this.syncCfg.gistToken && this.syncCfg.gistAuto !== false)) {
          this.scheduleCloudSync(800);
        }
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') onNetworkOrResume();
      });
      if (navigator.connection && navigator.connection.addEventListener) {
        navigator.connection.addEventListener('change', onNetworkOrResume);
      }
    },

    renderSyncPanel() {
      const qrArea = document.getElementById('lan-qr-area');
      const qrBox = document.getElementById('qr-container');
      const urlsEl = document.getElementById('lan-urls');
      if (this.serverInfo && this.serverInfo.lanUrls && this.serverInfo.lanUrls.length) {
        const primary = this.serverInfo.primaryUrl;
        qrArea.classList.remove('hidden');
        if (window.MiniQR) qrBox.innerHTML = window.MiniQR.toSVG(primary, 168);
        urlsEl.innerHTML =
          `<strong>📱 扫码打开（局域网实时同步）</strong>` +
          this.serverInfo.lanUrls
            .map((u) => `<div class="lan-url-chip" title="点击复制" onclick="navigator.clipboard?.writeText('${u}');App.toast('已复制地址')">${u}</div>`)
            .join('') +
          `<div class="muted small" style="margin-top:6px">同一局域网下的手机与电脑均可扫码互通</div>`;
      } else if (location.protocol === 'https:') {
        const pageUrl = location.href.split('#')[0].split('?')[0];
        qrArea.classList.remove('hidden');
        if (window.MiniQR) qrBox.innerHTML = window.MiniQR.toSVG(pageUrl, 168);
        urlsEl.innerHTML =
          `<strong>📱 扫码在其他设备打开在线版</strong>` +
          `<div class="lan-url-chip" title="点击复制" onclick="navigator.clipboard?.writeText('${pageUrl}');App.toast('已复制网址')">${pageUrl}</div>` +
          `<div class="muted small" style="margin-top:6px">建议固定使用此 HTTPS 网址或添加到主屏幕，换网无需重输同步凭据</div>`;
      } else {
        qrArea.classList.add('hidden');
      }
    },

    async persistCfgToLocalServerIfAvailable() {
      if (this.lanConnected && this.lanBaseUrl) {
        fetch(`${this.lanBaseUrl}/api/cfg`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cfg: this.syncCfg }),
        }).catch(() => {});
      }
    },

    async syncWithLan(silent = false) {
      const inputUrl = (document.getElementById('lan-server-url').value || '').trim().replace(/\/+$/, '');
      const base = inputUrl || this.lanBaseUrl || '';
      const msgEl = document.getElementById('lan-sync-msg');
      if (!base) {
        if (!silent) {
          msgEl.textContent = '请先填写本地局域网服务地址（例如 http://192.168.1.100:8765）';
          msgEl.className = 'sync-status-msg err';
        }
        return;
      }
      this.setSyncBadge('syncing', '同步中...');
      try {
        const resp = await fetch(`${base}/api/sync`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state: this.state }),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        if (!data.ok) throw new Error(data.error || '同步失败');

        this.state = mergeStates(this.state, data.state);
        this.saveState(false);
        this.lanBaseUrl = base;
        this.lanConnected = true;
        this.syncCfg.lanUrl = base;
        saveSyncCfg(this.syncCfg);

        const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        this.setSyncBadge('online', '已同步');
        msgEl.textContent = `✅ 局域网同步成功（${t}）· 收藏 ${this.getFavIds().length} 题 · 错题 ${this.getWrongIds().length} 题`;
        msgEl.className = 'sync-status-msg ok';
        if (!silent) this.toast('局域网数据已同步！');
        this.refreshActiveViewAfterSync();
      } catch (err) {
        this.lanConnected = false;
        this.setSyncBadge('', this.syncCfg.gistToken ? '云端待重连' : '离线本地');
        if (!silent) {
          msgEl.textContent = `❌ 无法连接局域网服务：${err.message}`;
          msgEl.className = 'sync-status-msg err';
        }
      }
    },

    encodeSyncCode() {
      const compact = {
        v: 2,
        f: this.state.favorites,
        w: this.state.wrongBook,
        a: this.state.answered,
        n: this.state.notes,
        c: this.state.customQuestions,
        h: this.state.examHistory.slice(0, 15),
      };
      const json = JSON.stringify(compact);
      const bytes = new TextEncoder().encode(json);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return 'MECH2:' + btoa(bin);
    },

    decodeSyncCode(raw) {
      const s = (raw || '').trim();
      if (!s) throw new Error('口令为空');
      let jsonStr = s;
      if (s.startsWith('MECH1:') || s.startsWith('MECH2:')) {
        const bin = atob(s.slice(6).replace(/\s+/g, ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        jsonStr = new TextDecoder().decode(bytes);
      }
      const obj = JSON.parse(jsonStr);
      if ((obj.v === 1 || obj.v === 2) && (obj.f || obj.w || obj.a || obj.c)) {
        return {
          version: 2,
          favorites: obj.f || {},
          wrongBook: obj.w || {},
          answered: obj.a || {},
          notes: obj.n || {},
          customQuestions: obj.c || {},
          examHistory: obj.h || [],
          settings: {},
        };
      }
      return obj;
    },

    async findExistingSyncGistId(headers) {
      try {
        const r = await fetch('https://api.github.com/gists?per_page=50', { headers, cache: 'no-store' });
        if (!r.ok) return '';
        const list = await r.json();
        const found = (list || []).find((g) => g.files && g.files['mech_design_quiz_sync.json']);
        return found ? found.id : '';
      } catch (e) {
        return '';
      }
    },

    async syncWithGist(silent = false, retryCount = 0) {
      if (this.gistInFlight) {
        this.pendingCloudSync = true;
        return;
      }
      const token = (document.getElementById('gist-token').value || this.syncCfg.gistToken || '').trim();
      let gistId = (document.getElementById('gist-id').value || this.syncCfg.gistId || '').trim();
      const msgEl = document.getElementById('cloud-sync-msg');
      if (!token) {
        if (!silent) {
          msgEl.textContent = '请先填写 GitHub Token（需勾选 gist 权限）';
          msgEl.className = 'sync-status-msg err';
        }
        return;
      }
      this.syncCfg.gistToken = token;
      if (gistId) this.syncCfg.gistId = gistId;
      saveSyncCfg(this.syncCfg);
      this.persistCfgToLocalServerIfAvailable();

      this.gistInFlight = true;
      this.setSyncBadge('syncing', '云同步中...');
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      };

      try {
        // Auto-discover existing Gist ID if blank so user never creates duplicates!
        if (!gistId) {
          gistId = await this.findExistingSyncGistId(headers);
        }

        let remoteState = emptyState();
        if (gistId) {
          const r = await fetch(`https://api.github.com/gists/${gistId}`, { headers, cache: 'no-store' });
          if (r.ok) {
            const g = await r.json();
            const f = g.files && g.files['mech_design_quiz_sync.json'];
            if (f) {
              let content = f.content;
              if (f.truncated && f.raw_url) {
                const rawResp = await fetch(f.raw_url, { cache: 'no-store' });
                if (rawResp.ok) content = await rawResp.text();
              }
              if (content) remoteState = JSON.parse(content);
            }
          } else if (r.status === 401) {
            throw new Error('Token 无效或已过期 (HTTP 401)');
          } else if (r.status !== 404) {
            throw new Error(`读取 Gist 失败 (HTTP ${r.status})`);
          }
        }

        const mergeSeq = this.mutationSeq;
        const merged = mergeStates(this.state, remoteState);
        const body = JSON.stringify({
          description: '机械设计刷题助手多端同步数据',
          public: false,
          files: {
            'mech_design_quiz_sync.json': { content: JSON.stringify(merged) },
          },
        });

        const url = gistId ? `https://api.github.com/gists/${gistId}` : 'https://api.github.com/gists';
        const method = gistId ? 'PATCH' : 'POST';
        const w = await fetch(url, { method, headers, body });
        if (!w.ok) throw new Error(`写入 Gist 失败 (HTTP ${w.status})`);
        const saved = await w.json();
        gistId = saved.id;

        document.getElementById('gist-id').value = gistId;
        this.syncCfg.gistId = gistId;
        saveSyncCfg(this.syncCfg);
        this.persistCfgToLocalServerIfAvailable();

        // Preserve any local edits (such as typing in "我的笔记") made while PATCH was in flight!
        const editedDuringSync = this.mutationSeq !== mergeSeq;
        this.state = editedDuringSync ? mergeStates(merged, this.state) : merged;
        this.pendingCloudSync = editedDuringSync;
        this.saveState(false);

        const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        this.setSyncBadge('online', '云端已同步');
        const doneCount = Object.values(this.state.answered || {}).filter((a) => a && a.choice).length;
        msgEl.textContent = `✅ 云端同步成功（${t}）· 已答 ${doneCount} 题 · 收藏 ${this.getFavIds().length} 题 · 错题 ${this.getWrongIds().length} 题（凭据已持久化，换网自动重连）`;
        msgEl.className = 'sync-status-msg ok';
        if (!silent) this.toast('云端答题卡、收藏夹与错题本已同步！');
        this.refreshActiveViewAfterSync();
      } catch (err) {
        this.setSyncBadge('', '网络待重连');
        // Retry automatically on transient network-handoff errors (up to 3 times)
        const isAuthErr = String(err.message || '').includes('401');
        if (!isAuthErr && retryCount < 3) {
          const backoff = [1500, 4000, 8000][retryCount] || 5000;
          clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(() => {
            if (navigator.onLine !== false) this.syncWithGist(true, retryCount + 1);
          }, backoff);
        }
        if (!silent) {
          msgEl.textContent = `❌ 云端同步失败：${err.message}（若刚切换网络，系统将在几秒内自动重试）`;
          msgEl.className = 'sync-status-msg err';
        }
      } finally {
        this.gistInFlight = false;
        const isTypingNote = document.activeElement && document.activeElement.id === 'q-note-input';
        if (this.pendingCloudSync && navigator.onLine !== false && !isTypingNote) {
          this.pendingCloudSync = false;
          this.scheduleCloudSync(1200);
        }
      }
    },

    async syncWithWebDAV() {
      const url = document.getElementById('dav-url').value.trim();
      const username = document.getElementById('dav-user').value.trim();
      const password = document.getElementById('dav-pass').value.trim();
      const msgEl = document.getElementById('cloud-sync-msg');
      if (!url) {
        msgEl.textContent = '请填写 WebDAV 文件完整 URL';
        msgEl.className = 'sync-status-msg err';
        return;
      }
      this.syncCfg.davUrl = url;
      this.syncCfg.davUser = username;
      this.syncCfg.davPass = password;
      saveSyncCfg(this.syncCfg);

      this.setSyncBadge('syncing', 'WebDAV同步...');
      const useProxy = this.lanConnected && this.lanBaseUrl;
      const davReq = async (method, data) => {
        if (useProxy) {
          const r = await fetch(`${this.lanBaseUrl}/api/webdav-proxy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, method, username, password, data }),
          });
          return await r.json();
        }
        const headers = {};
        if (username || password) headers['Authorization'] = 'Basic ' + btoa(`${username}:${password}`);
        if (method === 'PUT') headers['Content-Type'] = 'application/json; charset=utf-8';
        const r = await fetch(url, { method, headers, body: method === 'PUT' ? JSON.stringify(data) : undefined });
        return { ok: r.ok, status: r.status, body: method === 'GET' && r.ok ? await r.text() : '' };
      };

      try {
        let remoteState = emptyState();
        const getRes = await davReq('GET');
        if (getRes.ok && getRes.body) {
          try { remoteState = JSON.parse(getRes.body); } catch (e) {}
        }
        const merged = mergeStates(this.state, remoteState);
        const putRes = await davReq('PUT', merged);
        if (!putRes.ok) throw new Error(putRes.error || `HTTP ${putRes.status}`);
        this.state = mergeStates(merged, this.state);
        this.saveState(false);
        this.setSyncBadge('online', 'WebDAV已同步');
        msgEl.textContent = `✅ WebDAV 同步成功！收藏 ${this.getFavIds().length} 题 · 错题 ${this.getWrongIds().length} 题`;
        msgEl.className = 'sync-status-msg ok';
        this.toast('WebDAV 同步完成！');
        this.refreshActiveViewAfterSync();
      } catch (err) {
        this.setSyncBadge('', '离线本地');
        msgEl.textContent = `❌ WebDAV 同步失败：${err.message}`;
        msgEl.className = 'sync-status-msg err';
      }
    },

    // ---------------- Event Bindings ----------------
    bindEvents() {
      document.querySelectorAll('.nav-item, .bnav-item').forEach((btn) => {
        btn.addEventListener('click', () => this.switchTab(btn.dataset.tab));
      });
      document.getElementById('btn-back').addEventListener('click', () => this.switchTab('home'));
      document.getElementById('brand-area').addEventListener('click', () => this.switchTab('home'));
      document.getElementById('btn-sync-pill').addEventListener('click', () => this.switchTab('sync'));

      // Theme & Font
      document.getElementById('btn-theme').addEventListener('click', () => {
        this.state.settings.theme = this.state.settings.theme === 'dark' ? 'light' : 'dark';
        this.applySettings();
        this.saveState(false);
      });
      document.getElementById('btn-font').addEventListener('click', () => {
        const scales = [0.95, 1, 1.12, 1.24];
        const cur = this.state.settings.fontScale || 1;
        const next = scales[(scales.indexOf(cur) + 1) % scales.length];
        this.state.settings.fontScale = next;
        this.applySettings();
        this.saveState(false);
        this.toast(`字号已调整 (${Math.round(next * 100)}%)`);
      });

      // Home actions
      document.getElementById('btn-continue').addEventListener('click', () => {
        try {
          const last = JSON.parse(localStorage.getItem(LAST_SESSION_KEY) || 'null');
          if (last && last.ids && last.ids.length) {
            const firstTodo = last.ids.findIndex((id) => (last.redoing && last.redoing[id]) || !this.state.answered[id]?.choice);
            const idx = firstTodo >= 0 ? firstTodo : (last.index || 0);
            this.startQuiz({
              title: last.title,
              mode: last.mode || 'practice',
              ids: last.ids,
              startIndex: idx,
              freshRedo: !!last.freshRedo,
              redoingMap: last.redoing || null,
            });
            return;
          }
        } catch (e) {}
        const allIds = this.getActiveQuestions(false).map((q) => q.id);
        const firstTodo = allIds.findIndex((id) => !this.state.answered[id]?.choice);
        this.startQuiz({ title: '顺序刷题（全题库）', mode: 'practice', ids: allIds, startIndex: firstTodo >= 0 ? firstTodo : 0 });
      });

      document.getElementById('btn-random').addEventListener('click', () => {
        const ids = this.shuffle(this.getActiveQuestions(false).map((q) => q.id));
        this.startQuiz({ title: '随机刷题', mode: 'practice', ids });
      });

      document.getElementById('btn-mock').addEventListener('click', () => {
        this.startMockExam();
      });

      document.getElementById('btn-recite-all').addEventListener('click', () => {
        const ids = this.getActiveQuestions(false).map((q) => q.id);
        this.startQuiz({ title: '背题模式（全题库）', mode: 'recite', ids });
      });

      document.querySelectorAll('#view-home .seg-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          document.querySelectorAll('#view-home .seg-btn').forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          this.homeGroupBy = btn.dataset.group;
          this.renderHomeBanks();
        });
      });

      document.getElementById('chk-dedup').addEventListener('change', (e) => {
        this.state.settings.dedup = e.target.checked;
        this.saveState(false);
        this.renderHomeBanks();
      });

      // Quiz controls
      document.getElementById('btn-prev').addEventListener('click', () => {
        if (this.session.index > 0) {
          this.session.index--;
          this.session.activeGroupSubIdx = 0;
          this.renderQuestion();
          window.scrollTo({ top: 0, behavior: 'instant' });
        }
      });
      document.getElementById('btn-next').addEventListener('click', () => {
        const totalItems = this.getSessionItemCount();
        if (this.session.index < totalItems - 1) {
          this.session.index++;
          this.session.activeGroupSubIdx = 0;
          this.renderQuestion();
          window.scrollTo({ top: 0, behavior: 'instant' });
        } else if (this.session.mode === 'exam' && !this.session.examSubmitted) {
          this.submitExam();
        } else {
          this.toast('已经是最后一题啦！');
        }
      });
      document.getElementById('btn-redo-q').addEventListener('click', () => {
        const q = this.currentQuestion();
        if (!q) return;
        this.session.redoing[q.id] = true;
        this.renderQuestion();
        this.renderSheet();
      });
      document.getElementById('btn-fav-toggle').addEventListener('click', () => {
        const q = this.currentQuestion();
        if (q) this.toggleFavorite(q.id);
      });
      document.getElementById('btn-wrong-toggle').addEventListener('click', () => {
        const q = this.currentQuestion();
        if (q) this.toggleWrongBook(q.id);
      });
      document.getElementById('btn-show-exp').addEventListener('click', () => {
        if (this.currentExamItem()?.type === 'group') {
          if (!this.session.examSubmitted) this.toast('模拟考试交卷后将自动显示大题各小题解析');
          return;
        }
        const expEl = document.getElementById('q-explain');
        if (expEl.classList.contains('hidden')) {
          const q = this.currentQuestion();
          if (!q) return;
          document.getElementById('explain-verdict').textContent = '💡 查看解析';
          document.getElementById('explain-verdict').className = 'verdict info';
          document.getElementById('explain-ans').textContent = q.answer || '略';
          document.getElementById('explain-body').textContent = q.explanation || '（参考教材《机械设计》对应章节知识点）';
          const noteEl = document.getElementById('q-note-input');
          noteEl.dataset.qid = q.id;
          noteEl.value = this.state.notes[q.id]?.text || '';
          expEl.classList.remove('hidden');
        } else {
          expEl.classList.add('hidden');
        }
      });
      document.getElementById('btn-report-issue').addEventListener('click', () => this.openIssueModal());
      document.getElementById('btn-close-issue-modal').addEventListener('click', () => document.getElementById('issue-modal').classList.add('hidden'));
      document.getElementById('btn-cancel-issue').addEventListener('click', () => document.getElementById('issue-modal').classList.add('hidden'));
      document.getElementById('btn-submit-issue').addEventListener('click', () => this.submitIssueReport());

      document.getElementById('chk-recite-mode').addEventListener('change', (e) => {
        if (this.session.mode === 'exam') return;
        this.session.mode = e.target.checked ? 'recite' : 'practice';
        document.getElementById('quiz-mode-badge').textContent = e.target.checked ? '背题模式' : (this.session.freshRedo ? '错题重练' : '刷题模式');
        this.renderQuestion();
      });
      document.getElementById('btn-submit-exam').addEventListener('click', () => {
        const answeredCnt = Object.keys(this.session.examChoices).length;
        const left = this.session.ids.length - answeredCnt;
        if (left > 0 && !confirm(`还有 ${left} 题未作答，确定现在交卷吗？`)) return;
        this.submitExam();
      });
      document.getElementById('btn-close-exam-modal').addEventListener('click', () => {
        document.getElementById('exam-modal').classList.add('hidden');
      });

      document.getElementById('btn-open-sheet').addEventListener('click', () => {
        document.getElementById('sheet-panel').classList.toggle('open');
      });
      document.getElementById('btn-close-sheet').addEventListener('click', () => {
        document.getElementById('sheet-panel').classList.remove('open');
      });

      let noteLocalTimer = null;
      let noteCloudTimer = null;
      let noteDirty = false;
      const noteEl = document.getElementById('q-note-input');
      const saveNoteLocally = (qid, text) => {
        this.state.notes[qid] = { text, updatedAt: Date.now() };
        this.saveState(false);
        noteDirty = true;
        document.getElementById('note-saved-tip').classList.remove('hidden');
      };
      const flushNoteToCloud = () => {
        clearTimeout(noteLocalTimer);
        clearTimeout(noteCloudTimer);
        if (!noteDirty) return;
        noteDirty = false;
        // Trigger cloud/LAN sync only after user finishes typing or blurs the textarea
        if (this.lanBaseUrl && this.lanConnected) {
          clearTimeout(this.syncDebounce);
          this.syncDebounce = setTimeout(() => this.syncWithLan(true), 400);
        }
        if (this.syncCfg.gistToken && this.syncCfg.gistAuto !== false) {
          this.pendingCloudSync = true;
          this.scheduleCloudSync(400);
        }
      };

      noteEl.addEventListener('compositionstart', () => {
        this.isComposingNote = true;
        clearTimeout(noteCloudTimer);
      });
      noteEl.addEventListener('compositionend', (e) => {
        this.isComposingNote = false;
        const q = this.currentQuestion();
        if (!q) return;
        const qid = noteEl.dataset.qid || q.id;
        saveNoteLocally(qid, e.target.value);
        clearTimeout(noteCloudTimer);
        noteCloudTimer = setTimeout(() => {
          if (!this.isComposingNote) flushNoteToCloud();
        }, 3500);
      });
      noteEl.addEventListener('input', (e) => {
        const q = this.currentQuestion();
        if (!q) return;
        const qid = noteEl.dataset.qid || q.id;
        const text = e.target.value;
        // Cancel any pending cloud sync while actively typing so mid-sentence sync never fires
        clearTimeout(this.gistDebounce);
        clearTimeout(noteCloudTimer);
        clearTimeout(noteLocalTimer);
        noteLocalTimer = setTimeout(() => {
          saveNoteLocally(qid, text);
        }, 250);
        if (!this.isComposingNote) {
          noteCloudTimer = setTimeout(() => {
            if (!this.isComposingNote) {
              saveNoteLocally(qid, noteEl.value);
              flushNoteToCloud();
            }
          }, 3500);
        }
      });
      noteEl.addEventListener('blur', () => {
        const q = this.currentQuestion();
        const qid = noteEl.dataset.qid || (q && q.id);
        if (qid && noteEl.value !== (this.state.notes[qid]?.text || '')) {
          saveNoteLocally(qid, noteEl.value);
        }
        flushNoteToCloud();
      });

      // Wrong & Favorites
      document.getElementById('wrong-filter-chapter').addEventListener('change', () => this.renderWrongList());
      document.getElementById('wrong-filter-source').addEventListener('change', () => this.renderWrongList());
      document.getElementById('chk-auto-remove-wrong').addEventListener('change', (e) => {
        this.state.settings.autoRemoveWrong = e.target.checked;
        this.saveState(false);
      });
      document.getElementById('btn-practice-wrong').addEventListener('click', () => {
        this.startQuiz({ title: '错题本专练', mode: 'practice', ids: this.getFilteredWrongIds(), freshRedo: true });
      });
      document.getElementById('btn-practice-wrong-rand').addEventListener('click', () => {
        this.startQuiz({ title: '错题随机重练', mode: 'practice', ids: this.shuffle(this.getFilteredWrongIds()), freshRedo: true });
      });

      document.getElementById('fav-filter-chapter').addEventListener('change', () => this.renderFavList());
      document.getElementById('fav-filter-source').addEventListener('change', () => this.renderFavList());
      document.getElementById('btn-practice-fav').addEventListener('click', () => {
        this.startQuiz({ title: '收藏夹专练', mode: 'practice', ids: this.getFilteredFavIds() });
      });
      document.getElementById('btn-recite-fav').addEventListener('click', () => {
        this.startQuiz({ title: '收藏夹背题', mode: 'recite', ids: this.getFilteredFavIds() });
      });

      // Search
      document.getElementById('search-input').addEventListener('input', () => this.renderSearch());
      document.getElementById('search-chapter').addEventListener('change', () => this.renderSearch());

      // Question Import bindings
      document.getElementById('btn-add-single-q').addEventListener('click', () => this.addSingleImportedQuestion());
      document.getElementById('btn-import-json-q').addEventListener('click', () => {
        const text = document.getElementById('imp-json-box').value.trim();
        if (!text) return this.toast('请先粘贴 JSON 内容');
        this.importBatchJson(text);
      });
      document.getElementById('file-import-qjson').addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          document.getElementById('imp-json-box').value = reader.result;
          this.importBatchJson(reader.result);
        };
        reader.readAsText(file);
        e.target.value = '';
      });
      document.getElementById('btn-export-custom-q').addEventListener('click', () => {
        const list = Object.values(this.state.customQuestions || {})
          .filter((e) => e && e.active !== false && e.q)
          .map((e) => e.q);
        if (!list.length) return this.toast('暂无可导出的自定义题目');
        const blob = new Blob([JSON.stringify(list, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `机械设计自定义题目_${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        this.toast(`已导出 ${list.length} 道自定义题目 JSON`);
      });

      document.querySelectorAll('#agent-prompt-tabs .seg-btn').forEach((b) => {
        b.addEventListener('click', () => {
          document.querySelectorAll('#agent-prompt-tabs .seg-btn').forEach((x) => x.classList.remove('active'));
          b.classList.add('active');
          this.renderAgentPrompt(b.dataset.agent);
        });
      });
      document.getElementById('btn-copy-agent-prompt').addEventListener('click', async () => {
        const area = document.getElementById('agent-prompt-preview');
        area.select();
        try { await navigator.clipboard.writeText(area.value); } catch (e) {}
        this.toast('已复制 AI Agent 提示词！');
      });

      // Persist Gist Token / ID immediately when typed (never lost on refresh or network switch)
      document.getElementById('gist-token').addEventListener('change', (e) => {
        this.syncCfg.gistToken = e.target.value.trim();
        saveSyncCfg(this.syncCfg);
        this.persistCfgToLocalServerIfAvailable();
      });
      document.getElementById('gist-id').addEventListener('change', (e) => {
        this.syncCfg.gistId = e.target.value.trim();
        saveSyncCfg(this.syncCfg);
        this.persistCfgToLocalServerIfAvailable();
      });
      document.getElementById('btn-copy-cfg-link').addEventListener('click', async () => {
        const token = (document.getElementById('gist-token').value || this.syncCfg.gistToken || '').trim();
        const gistId = (document.getElementById('gist-id').value || this.syncCfg.gistId || '').trim();
        if (!token) return this.toast('请先填写 GitHub Token');
        const payload = JSON.stringify({ gistToken: token, gistId, gistAuto: this.syncCfg.gistAuto !== false });
        const bytes = new TextEncoder().encode(payload);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        const base = location.href.split('#')[0];
        const link = `${base}#gist_cfg=${b64}`;
        try { await navigator.clipboard.writeText(link); } catch (e) {}
        this.toast('已复制专属配置书签链接（注意保密，切勿公开分享）', 3200);
      });

      // Sync controls
      document.getElementById('btn-lan-sync').addEventListener('click', () => this.syncWithLan(false));
      document.getElementById('btn-gen-code').addEventListener('click', async () => {
        const code = this.encodeSyncCode();
        const box = document.getElementById('sync-code-box');
        box.value = code;
        box.select();
        try { await navigator.clipboard.writeText(code); } catch (e) {}
        document.getElementById('code-sync-msg').textContent = `✅ 已生成同步口令（${code.length} 字符）并尝试复制，发到另一台设备粘贴合并即可！`;
        document.getElementById('code-sync-msg').className = 'sync-status-msg ok';
        this.toast('同步口令已生成！');
      });
      document.getElementById('btn-import-code').addEventListener('click', () => {
        const msgEl = document.getElementById('code-sync-msg');
        try {
          const remote = this.decodeSyncCode(document.getElementById('sync-code-box').value);
          this.state = mergeStates(this.state, remote);
          this.saveState(true);
          this.refreshActiveViewAfterSync();
          msgEl.textContent = `✅ 智能合并成功！当前共收藏 ${this.getFavIds().length} 题，错题本 ${this.getWrongIds().length} 题。`;
          msgEl.className = 'sync-status-msg ok';
          this.toast('多端数据合并完成！');
        } catch (err) {
          msgEl.textContent = `❌ 口令格式无效：${err.message}`;
          msgEl.className = 'sync-status-msg err';
        }
      });
      document.getElementById('btn-export-json').addEventListener('click', () => {
        const blob = new Blob([JSON.stringify(this.state, null, 2)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `机械设计刷题备份_${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        this.toast('已导出 JSON 备份文件');
      });
      document.getElementById('file-import-json').addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const remote = JSON.parse(reader.result);
            this.state = mergeStates(this.state, remote);
            this.saveState(true);
            this.refreshActiveViewAfterSync();
            document.getElementById('code-sync-msg').textContent = `✅ 已从 ${file.name} 智能合并全部数据！`;
            document.getElementById('code-sync-msg').className = 'sync-status-msg ok';
            this.toast('备份文件合并成功！');
          } catch (err) {
            this.toast('JSON 文件解析失败');
          }
        };
        reader.readAsText(file);
        e.target.value = '';
      });

      document.querySelectorAll('#view-sync .seg-btn').forEach((b) => {
        b.addEventListener('click', () => {
          document.querySelectorAll('#view-sync .seg-btn').forEach((x) => x.classList.remove('active'));
          b.classList.add('active');
          document.getElementById('cloud-gist-form').classList.toggle('hidden', b.dataset.cloud !== 'gist');
          document.getElementById('cloud-webdav-form').classList.toggle('hidden', b.dataset.cloud !== 'webdav');
        });
      });
      document.getElementById('btn-gist-sync').addEventListener('click', () => this.syncWithGist(false, 0));
      const chkGistAuto = document.getElementById('chk-gist-auto');
      if (chkGistAuto) {
        chkGistAuto.addEventListener('change', (e) => {
          this.syncCfg.gistAuto = e.target.checked;
          saveSyncCfg(this.syncCfg);
          this.persistCfgToLocalServerIfAvailable();
        });
      }
      document.getElementById('btn-dav-sync').addEventListener('click', () => this.syncWithWebDAV());

      document.getElementById('btn-reset-progress').addEventListener('click', () => {
        if (!confirm('确定清空已刷题进度？（收藏夹、错题本、笔记与导入题目都会保留）')) return;
        this.state.answered = {};
        this.saveState(true);
        this.refreshActiveViewAfterSync();
        this.toast('答题进度已清空');
      });
      document.getElementById('btn-reset-all').addEventListener('click', () => {
        if (!confirm('确定重置全部本地数据（包括收藏夹、错题本、笔记与导入题目）？此操作不可撤销！')) return;
        this.state = emptyState();
        localStorage.removeItem(LAST_SESSION_KEY);
        this.saveState(false);
        this.applySettings();
        this.refreshActiveViewAfterSync();
        this.toast('本地数据已全部重置');
      });

      // Keyboard shortcuts
      document.addEventListener('keydown', (e) => {
        if (this.currentTab !== 'quiz') return;
        if (!document.getElementById('issue-modal').classList.contains('hidden')) return;
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
        const key = e.key.toUpperCase();
        const mapNum = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
        if (mapNum[key]) {
          this.chooseOption(mapNum[key]);
        } else if (e.key === 'ArrowRight' || e.key === 'Enter') {
          document.getElementById('btn-next').click();
        } else if (e.key === 'ArrowLeft') {
          document.getElementById('btn-prev').click();
        } else if (key === 'F') {
          document.getElementById('btn-fav-toggle').click();
        } else if (key === 'E') {
          document.getElementById('btn-show-exp').click();
        }
      });

      // Touch swipe gestures
      let touchStartX = 0, touchStartY = 0;
      const qCard = document.getElementById('q-card');
      qCard.addEventListener('touchstart', (e) => {
        touchStartX = e.changedTouches[0].screenX;
        touchStartY = e.changedTouches[0].screenY;
      }, { passive: true });
      qCard.addEventListener('touchend', (e) => {
        const dx = e.changedTouches[0].screenX - touchStartX;
        const dy = e.changedTouches[0].screenY - touchStartY;
        if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.5) {
          if (dx < 0) document.getElementById('btn-next').click();
          else document.getElementById('btn-prev').click();
        }
      }, { passive: true });
    },

    shuffle(arr) {
      const a = [...arr];
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    },

    esc(s) {
      return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    },
  };

  window.App = App;
  document.addEventListener('DOMContentLoaded', () => App.init());
})();
