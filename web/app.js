/**
 * 机械设计 · 跨平台刷题助手
 * 支持 Windows / Android / 鸿蒙 4 及以下
 * 具备跨平台收藏夹、错题本、笔记与进度智能合并同步（局域网扫码 / 同步口令 / GitHub Gist / WebDAV）
 */
(function () {
  const STORAGE_KEY = 'mech_quiz_state_v1';
  const SYNC_CFG_KEY = 'mech_quiz_sync_cfg_v1';
  const LAST_SESSION_KEY = 'mech_quiz_last_session_v1';

  const QUESTIONS = Array.isArray(window.QUIZ_QUESTIONS) ? window.QUIZ_QUESTIONS : [];
  const Q_BY_ID = new Map(QUESTIONS.map((q) => [q.id, q]));

  // ---------------- State Helpers ----------------
  function emptyState() {
    return {
      version: 1,
      updatedAt: 0,
      favorites: {},   // qid -> { active, updatedAt }
      wrongBook: {},   // qid -> { active, count, lastWrong, updatedAt }
      answered: {},    // qid -> { choice, correct, updatedAt }
      notes: {},       // qid -> { text, updatedAt }
      examHistory: [],
      settings: {
        theme: 'light',
        fontScale: 1,
        autoRemoveWrong: false,
        dedup: true,
      },
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const st = emptyState();
        Object.assign(st, parsed);
        st.settings = Object.assign(emptyState().settings, parsed.settings || {});
        return st;
      }
    } catch (e) {}
    return emptyState();
  }

  function loadSyncCfg() {
    try {
      return JSON.parse(localStorage.getItem(SYNC_CFG_KEY) || '{}');
    } catch (e) {
      return {};
    }
  }

  function saveSyncCfg(cfg) {
    localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(cfg));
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

    const histMap = new Map();
    for (const h of [...(a.examHistory || []), ...(b.examHistory || [])]) {
      const id = h.id || `${h.date}_${h.score}`;
      histMap.set(id, h);
    }
    out.examHistory = Array.from(histMap.values())
      .sort((x, y) => (y.date || 0) - (x.date || 0))
      .slice(0, 50);

    out.settings = Object.assign({}, a.settings || {}, b.settings || {});
    out.updatedAt = Date.now();
    return out;
  }

  // ---------------- App Runtime ----------------
  const App = {
    state: loadState(),
    syncCfg: loadSyncCfg(),
    currentTab: 'home',
    homeGroupBy: 'source', // 'source' | 'chapter'
    lanConnected: false,
    lanBaseUrl: '',
    syncDebounce: null,

    // Active Quiz Session
    session: {
      title: '',
      mode: 'practice', // 'practice' | 'recite' | 'exam'
      ids: [],
      index: 0,
      examChoices: {}, // qid -> choice
      examSubmitted: false,
      timerHandle: null,
      startTime: 0,
    },

    init() {
      this.applySettings();
      this.populateFilterSelects();
      this.bindEvents();
      this.renderAllStats();
      this.renderHomeBanks();
      this.initSyncOnLoad();
      this.registerSW();
    },

    registerSW() {
      if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
      }
    },

    saveState(triggerSync = true) {
      this.state.updatedAt = Date.now();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      this.renderAllStats();
      if (triggerSync) {
        if (this.lanBaseUrl) {
          clearTimeout(this.syncDebounce);
          this.syncDebounce = setTimeout(() => this.syncWithLan(true), 700);
        } else if (this.syncCfg.gistToken && this.syncCfg.gistAuto !== false) {
          clearTimeout(this.gistDebounce);
          this.gistDebounce = setTimeout(() => this.syncWithGist(true), 2500);
        }
      }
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

    toast(msg, ms = 2200) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.remove('hidden');
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
    },

    // ---------------- Helpers ----------------
    getActiveQuestions(forPaper = false) {
      if (forPaper || this.state.settings.dedup === false) return QUESTIONS;
      return QUESTIONS.filter((q) => !q.dupOf);
    },

    isFav(qid) {
      return !!(this.state.favorites[qid] && this.state.favorites[qid].active);
    },

    isWrong(qid) {
      return !!(this.state.wrongBook[qid] && this.state.wrongBook[qid].active);
    },

    getFavIds() {
      return QUESTIONS.filter((q) => this.isFav(q.id)).map((q) => q.id);
    },

    getWrongIds() {
      return QUESTIONS.filter((q) => this.isWrong(q.id))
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
      if (tab === 'sync') this.renderSyncPanel();
      window.scrollTo({ top: 0, behavior: 'instant' });
    },

    // ---------------- Stats & Filters ----------------
    populateFilterSelects() {
      const chapters = [...new Set(QUESTIONS.map((q) => q.chapter).filter(Boolean))];
      const sources = [...new Set(QUESTIONS.map((q) => q.source).filter(Boolean))];

      const fill = (id, items, label) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.innerHTML = `<option value="">${label}</option>` + items.map((x) => `<option value="${this.esc(x)}">${this.esc(x)}</option>`).join('');
      };
      fill('wrong-filter-chapter', chapters, '全部章节');
      fill('wrong-filter-source', sources, '全部来源');
      fill('fav-filter-chapter', chapters, '全部章节');
      fill('fav-filter-source', sources, '全部来源');
      fill('search-chapter', chapters, '全部章节');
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

      const wm = document.getElementById('badge-wrong-mob');
      if (wm) { wm.textContent = wrongCount > 99 ? '99+' : wrongCount; wm.classList.toggle('hidden', wrongCount === 0); }
      const fm = document.getElementById('badge-fav-mob');
      if (fm) { fm.textContent = favCount > 99 ? '99+' : favCount; fm.classList.toggle('hidden', favCount === 0); }
    },

    renderHomeBanks() {
      const grid = document.getElementById('bank-grid');
      const groupBy = this.homeGroupBy;
      const pool = groupBy === 'source' ? QUESTIONS : this.getActiveQuestions(false);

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
        cards.push(`
          <div class="bank-card" data-group-type="${groupBy}" data-group-name="${this.esc(name)}">
            <div class="bank-card-top">
              <div class="bank-title">${this.esc(name)}</div>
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
          const list = (type === 'source' ? QUESTIONS : this.getActiveQuestions(false))
            .filter((q) => (type === 'source' ? q.source : q.chapter) === name)
            .map((q) => q.id);
          // Resume at first unanswered question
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

    // ---------------- Quiz Engine ----------------
    startQuiz({ title, mode = 'practice', ids, startIndex = 0 }) {
      if (!ids || !ids.length) {
        this.toast('没有可练习的题目');
        return;
      }
      this.stopTimer();
      this.session = {
        title,
        mode,
        ids: [...ids],
        index: Math.max(0, Math.min(startIndex, ids.length - 1)),
        examChoices: {},
        examSubmitted: false,
        timerHandle: null,
        startTime: Date.now(),
      };
      if (mode !== 'exam') {
        try {
          localStorage.setItem(LAST_SESSION_KEY, JSON.stringify({ title, mode, ids: this.session.ids, index: this.session.index }));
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

      const badgeMap = { practice: '刷题模式', recite: '背题模式', exam: '模拟考试' };
      document.getElementById('quiz-mode-badge').textContent = badgeMap[mode] || '刷题';

      this.switchTab('quiz');
      this.renderQuestion();
      this.renderSheet();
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
      return Q_BY_ID.get(this.session.ids[this.session.index]);
    },

    renderQuestion() {
      const q = this.currentQuestion();
      if (!q) return;

      const idx = this.session.index;
      const total = this.session.ids.length;
      document.getElementById('quiz-counter').textContent = `${idx + 1} / ${total}`;
      document.getElementById('quiz-progress-fill').style.width = `${((idx + 1) / total) * 100}%`;

      document.getElementById('q-source').textContent = `${q.source} · 第${q.num}题`;
      document.getElementById('q-chapter').textContent = q.chapter || '机械设计';

      const wb = this.state.wrongBook[q.id];
      const wrongBadge = document.getElementById('q-wrong-cnt');
      if (wb && wb.active && wb.count > 0) {
        wrongBadge.textContent = `已错 ${wb.count} 次`;
        wrongBadge.classList.remove('hidden');
      } else {
        wrongBadge.classList.add('hidden');
      }

      // Context (shared stem)
      const ctxEl = document.getElementById('q-context');
      if (q.context) {
        ctxEl.textContent = q.context;
        ctxEl.classList.remove('hidden');
      } else {
        ctxEl.classList.add('hidden');
      }

      document.getElementById('q-stem').textContent = q.stem;

      // Images
      const imgWrap = document.getElementById('q-images');
      if (q.images && q.images.length) {
        imgWrap.innerHTML = q.images
          .map((src) => {
            const fullSrc = (window.QUIZ_IMAGE_MAP && window.QUIZ_IMAGE_MAP[src]) || `./assets/images/${src}`;
            return `<img src="${fullSrc}" alt="题目配图" loading="lazy" />`;
          })
          .join('');
        imgWrap.querySelectorAll('img').forEach((im) => {
          im.addEventListener('click', () => {
            document.getElementById('lightbox-img').src = im.src;
            document.getElementById('lightbox').classList.remove('hidden');
          });
        });
        imgWrap.classList.remove('hidden');
      } else {
        imgWrap.innerHTML = '';
        imgWrap.classList.add('hidden');
      }

      // Determine user choice & reveal state
      const isExam = this.session.mode === 'exam';
      const isRecite = this.session.mode === 'recite';
      let userChoice = null;
      if (isExam) {
        userChoice = this.session.examChoices[q.id] || null;
      } else {
        // In practice mode, show choice made in this session or saved?
        // Using session.examChoices for current session attempts lets user re-practice freely!
        userChoice = this.session.examChoices[q.id] || null;
      }
      const showResult = isRecite || (isExam ? this.session.examSubmitted : !!userChoice);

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
        document.getElementById('q-note-input').value = this.state.notes[q.id]?.text || '';
        document.getElementById('note-saved-tip').classList.add('hidden');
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
      document.getElementById('btn-next').textContent = idx === total - 1 ? (isExam && !this.session.examSubmitted ? '交卷 →' : '完成') : '下一题 →';

      // Save last session index
      if (!isExam) {
        try {
          const last = JSON.parse(localStorage.getItem(LAST_SESSION_KEY) || '{}');
          if (last.ids) {
            last.index = idx;
            localStorage.setItem(LAST_SESSION_KEY, JSON.stringify(last));
          }
        } catch (e) {}
      }

      this.updateSheetHighlight();
    },

    chooseOption(choice) {
      const q = this.currentQuestion();
      if (!q) return;

      if (this.session.mode === 'exam') {
        if (this.session.examSubmitted) return;
        this.session.examChoices[q.id] = choice;
        this.renderQuestion();
        this.renderSheet();
        return;
      }

      if (this.session.mode === 'recite') return;
      if (this.session.examChoices[q.id]) return; // already answered in this round

      this.session.examChoices[q.id] = choice;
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
      let wrongIds = [];
      const now = Date.now();
      for (const id of this.session.ids) {
        const q = Q_BY_ID.get(id);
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
        ? `本次错题（${wrongIds.length} 题）已自动加入跨平台错题本！`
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

    renderSheet() {
      const grid = document.getElementById('sheet-grid');
      const isExam = this.session.mode === 'exam';
      grid.innerHTML = this.session.ids
        .map((id, i) => {
          const q = Q_BY_ID.get(id);
          const ch = this.session.examChoices[id];
          let cls = 'sheet-cell';
          if (i === this.session.index) cls += ' cur';
          if (this.isFav(id)) cls += ' fav';
          if (ch) {
            if (isExam && !this.session.examSubmitted) cls += ' answered';
            else cls += ch === q.answer ? ' ok' : ' err';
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
      const cells = document.querySelectorAll('#sheet-grid .sheet-cell');
      cells.forEach((c, i) => {
        c.classList.toggle('cur', i === this.session.index);
        const id = this.session.ids[i];
        c.classList.toggle('fav', this.isFav(id));
      });
    },

    toggleFavorite(qid) {
      const cur = this.isFav(qid);
      this.state.favorites[qid] = { active: !cur, updatedAt: Date.now() };
      this.saveState(true);
      this.toast(!cur ? '⭐ 已加入收藏夹' : '已取消收藏');
      if (this.currentTab === 'quiz') {
        this.renderQuestion();
      } else if (this.currentTab === 'favorites') {
        this.renderFavList();
      }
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
      if (this.currentTab === 'quiz') {
        this.renderQuestion();
      } else if (this.currentTab === 'wrong') {
        this.renderWrongList();
      }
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
          const q = Q_BY_ID.get(id);
          const wb = this.state.wrongBook[id];
          const note = this.state.notes[id]?.text;
          return `
            <div class="q-list-item" data-idx="${idx}" data-qid="${q.id}">
              <div class="q-list-head">
                <div>
                  <span class="tag chapter">${this.esc(q.chapter)}</span>
                  <span class="tag source">${this.esc(q.source)} #${q.num}</span>
                  ${wb && wb.active ? `<span class="tag wrong-cnt">错 ${wb.count || 1} 次</span>` : ''}
                </div>
                <div>
                  ${modeType === 'wrong' ? `<button class="btn-sm ghost btn-del-wrong" data-qid="${q.id}">移出</button>` : ''}
                  ${modeType === 'fav' ? `<button class="btn-sm ghost btn-del-fav" data-qid="${q.id}">取消收藏</button>` : ''}
                </div>
              </div>
              <div class="q-list-stem">${this.esc(q.stem)}</div>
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
        const q = Q_BY_ID.get(id);
        return (!ch || q.chapter === ch) && (!src || q.source === src);
      });
    },

    renderWrongList() {
      this.renderQuestionList('wrong-list', this.getFilteredWrongIds(), 'wrong');
    },

    getFilteredFavIds() {
      const ch = document.getElementById('fav-filter-chapter').value;
      const src = document.getElementById('fav-filter-source').value;
      return this.getFavIds().filter((id) => {
        const q = Q_BY_ID.get(id);
        return (!ch || q.chapter === ch) && (!src || q.source === src);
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
          q.stem,
          q.context || '',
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

    // ---------------- Cross-Platform Sync Engine ----------------
    setSyncBadge(status, label) {
      const dot = document.getElementById('sync-dot');
      const lbl = document.getElementById('sync-label');
      dot.className = 'sync-dot ' + (status || '');
      lbl.textContent = label;
    },

    async initSyncOnLoad() {
      // Populate saved sync config inputs
      if (this.syncCfg.lanUrl) document.getElementById('lan-server-url').value = this.syncCfg.lanUrl;
      if (this.syncCfg.gistToken) document.getElementById('gist-token').value = this.syncCfg.gistToken;
      if (this.syncCfg.gistId) document.getElementById('gist-id').value = this.syncCfg.gistId;
      const chkAuto = document.getElementById('chk-gist-auto');
      if (chkAuto) chkAuto.checked = this.syncCfg.gistAuto !== false;
      if (this.syncCfg.davUrl) document.getElementById('dav-url').value = this.syncCfg.davUrl;
      if (this.syncCfg.davUser) document.getElementById('dav-user').value = this.syncCfg.davUser;
      if (this.syncCfg.davPass) document.getElementById('dav-pass').value = this.syncCfg.davPass;

      // Auto-detect if served by local/LAN server.py (only on localhost / private LAN IPs)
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
              await this.syncWithLan(true);
              return;
            }
          }
        } catch (e) {}
      }

      // If GitHub Gist cloud sync is configured & auto-sync enabled, auto-pull & merge on load!
      if (this.syncCfg.gistToken && this.syncCfg.gistAuto !== false) {
        await this.syncWithGist(true);
        return;
      }

      // If user previously configured a LAN URL (e.g. from offline HTML), try silently
      if (this.syncCfg.lanUrl && isLocalHost) {
        this.lanBaseUrl = this.syncCfg.lanUrl.replace(/\/+$/, '');
        this.syncWithLan(true);
      } else {
        this.setSyncBadge('', location.protocol === 'https:' ? '在线/本地' : '离线本地');
      }
    },

    renderSyncPanel() {
      const qrArea = document.getElementById('lan-qr-area');
      const qrBox = document.getElementById('qr-container');
      const urlsEl = document.getElementById('lan-urls');
      if (this.serverInfo && this.serverInfo.lanUrls && this.serverInfo.lanUrls.length) {
        const primary = this.serverInfo.primaryUrl;
        qrArea.classList.remove('hidden');
        if (window.MiniQR) {
          qrBox.innerHTML = window.MiniQR.toSVG(primary, 168);
        }
        urlsEl.innerHTML =
          `<strong>📱 手机扫码打开（局域网实时同步）</strong>` +
          this.serverInfo.lanUrls
            .map((u) => `<div class="lan-url-chip" title="点击复制" onclick="navigator.clipboard?.writeText('${u}');App.toast('已复制地址')">${u}</div>`)
            .join('') +
          `<div class="muted small" style="margin-top:6px">确保手机与电脑连在同一个 Wi-Fi 或手机热点下</div>`;
      } else if (location.protocol === 'https:') {
        const pageUrl = location.href.split('#')[0].split('?')[0];
        qrArea.classList.remove('hidden');
        if (window.MiniQR) {
          qrBox.innerHTML = window.MiniQR.toSVG(pageUrl, 168);
        }
        urlsEl.innerHTML =
          `<strong>📱 手机扫码直接打开在线版（支持 PWA 离线安装）</strong>` +
          `<div class="lan-url-chip" title="点击复制" onclick="navigator.clipboard?.writeText('${pageUrl}');App.toast('已复制网址')">${pageUrl}</div>` +
          `<div class="muted small" style="margin-top:6px">华为鸿蒙4/安卓扫码打开后可「添加到主屏幕」，配合下方 GitHub Gist 或口令即可跨设备同步收藏夹与错题本</div>`;
      } else {
        qrArea.classList.add('hidden');
      }
    },

    async syncWithLan(silent = false) {
      const inputUrl = (document.getElementById('lan-server-url').value || '').trim().replace(/\/+$/, '');
      const base = inputUrl || this.lanBaseUrl || (location.protocol.startsWith('http') ? location.origin : '');
      const msgEl = document.getElementById('lan-sync-msg');
      if (!base) {
        if (!silent) {
          msgEl.textContent = '请先填写电脑端局域网地址（例如 http://192.168.1.100:8765）';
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
        if (!silent) this.toast('局域网收藏夹与错题本已同步！');
        if (this.currentTab === 'home') this.renderHomeBanks();
        if (this.currentTab === 'wrong') this.renderWrongList();
        if (this.currentTab === 'favorites') this.renderFavList();
      } catch (err) {
        this.setSyncBadge('', '离线本地');
        if (!silent) {
          msgEl.textContent = `❌ 无法连接同步服务器：${err.message}（请确认电脑已运行 启动刷题软件.bat 且在同一局域网）`;
          msgEl.className = 'sync-status-msg err';
        }
      }
    },

    // Compact sync code (Base64 encoded minimal payload — 100% compatible with HarmonyOS 4 / Android / Windows)
    encodeSyncCode() {
      const compact = {
        v: 1,
        f: this.state.favorites,
        w: this.state.wrongBook,
        a: this.state.answered,
        n: this.state.notes,
        h: this.state.examHistory.slice(0, 15),
      };
      const json = JSON.stringify(compact);
      const bytes = new TextEncoder().encode(json);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return 'MECH1:' + btoa(bin);
    },

    decodeSyncCode(raw) {
      const s = (raw || '').trim();
      if (!s) throw new Error('口令为空');
      let jsonStr = s;
      if (s.startsWith('MECH1:')) {
        const bin = atob(s.slice(6).replace(/\s+/g, ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        jsonStr = new TextDecoder().decode(bytes);
      }
      const obj = JSON.parse(jsonStr);
      if (obj.v === 1 && (obj.f || obj.w || obj.a)) {
        return {
          version: 1,
          favorites: obj.f || {},
          wrongBook: obj.w || {},
          answered: obj.a || {},
          notes: obj.n || {},
          examHistory: obj.h || [],
          settings: {},
        };
      }
      return obj;
    },

    async syncWithGist(silent = false) {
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
      this.syncCfg.gistId = gistId;
      saveSyncCfg(this.syncCfg);

      this.setSyncBadge('syncing', '云同步中...');
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
      };
      try {
        let remoteState = emptyState();
        if (gistId) {
          const r = await fetch(`https://api.github.com/gists/${gistId}`, { headers });
          if (r.ok) {
            const g = await r.json();
            const f = g.files && g.files['mech_design_quiz_sync.json'];
            if (f && f.content) {
              remoteState = JSON.parse(f.content);
            }
          } else if (r.status !== 404) {
            throw new Error(`读取 Gist 失败 (HTTP ${r.status})`);
          }
        }

        const merged = mergeStates(this.state, remoteState);
        const body = JSON.stringify({
          description: '机械设计跨平台刷题助手同步数据',
          public: false,
          files: {
            'mech_design_quiz_sync.json': { content: JSON.stringify(merged, null, 2) },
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

        this.state = merged;
        this.saveState(false);
        const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        this.setSyncBadge('online', '云端已同步');
        msgEl.textContent = `✅ GitHub Gist 同步成功（${t}）！Gist ID: ${gistId} · 收藏 ${this.getFavIds().length} 题 · 错题 ${this.getWrongIds().length} 题`;
        msgEl.className = 'sync-status-msg ok';
        if (!silent) this.toast('云端收藏夹与错题本已同步！');
        if (this.currentTab === 'home') this.renderHomeBanks();
        if (this.currentTab === 'wrong') this.renderWrongList();
        if (this.currentTab === 'favorites') this.renderFavList();
      } catch (err) {
        this.setSyncBadge('', location.protocol === 'https:' ? '在线/本地' : '离线本地');
        if (!silent) {
          msgEl.textContent = `❌ 云端同步失败：${err.message}`;
          msgEl.className = 'sync-status-msg err';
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
        this.state = merged;
        this.saveState(false);
        this.setSyncBadge('online', 'WebDAV已同步');
        msgEl.textContent = `✅ WebDAV 同步成功！收藏 ${this.getFavIds().length} 题 · 错题 ${this.getWrongIds().length} 题`;
        msgEl.className = 'sync-status-msg ok';
        this.toast('WebDAV 同步完成！');
      } catch (err) {
        this.setSyncBadge('', '离线本地');
        msgEl.textContent = `❌ WebDAV 同步失败：${err.message}（若在手机直接遇到跨域限制，建议使用 GitHub Gist 或局域网/口令同步）`;
        msgEl.className = 'sync-status-msg err';
      }
    },

    // ---------------- Event Bindings ----------------
    bindEvents() {
      // Navigation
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
            this.startQuiz({ title: last.title, mode: last.mode || 'practice', ids: last.ids, startIndex: last.index || 0 });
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
        const ids = this.shuffle(this.getActiveQuestions(false).map((q) => q.id)).slice(0, 45);
        this.startQuiz({ title: '模拟考试（45题）', mode: 'exam', ids });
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
          this.renderQuestion();
        }
      });
      document.getElementById('btn-next').addEventListener('click', () => {
        if (this.session.index < this.session.ids.length - 1) {
          this.session.index++;
          this.renderQuestion();
        } else if (this.session.mode === 'exam' && !this.session.examSubmitted) {
          this.submitExam();
        } else {
          this.toast('已经是最后一题啦！');
        }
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
        const expEl = document.getElementById('q-explain');
        if (expEl.classList.contains('hidden')) {
          const q = this.currentQuestion();
          if (!q) return;
          document.getElementById('explain-verdict').textContent = '💡 查看解析';
          document.getElementById('explain-verdict').className = 'verdict info';
          document.getElementById('explain-ans').textContent = q.answer || '略';
          document.getElementById('explain-body').textContent = q.explanation || '（参考教材《机械设计》对应章节知识点）';
          document.getElementById('q-note-input').value = this.state.notes[q.id]?.text || '';
          expEl.classList.remove('hidden');
        } else {
          expEl.classList.add('hidden');
        }
      });
      document.getElementById('chk-recite-mode').addEventListener('change', (e) => {
        if (this.session.mode === 'exam') return;
        this.session.mode = e.target.checked ? 'recite' : 'practice';
        document.getElementById('quiz-mode-badge').textContent = e.target.checked ? '背题模式' : '刷题模式';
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

      // Answer sheet toggle (mobile)
      document.getElementById('btn-open-sheet').addEventListener('click', () => {
        document.getElementById('sheet-panel').classList.toggle('open');
      });
      document.getElementById('btn-close-sheet').addEventListener('click', () => {
        document.getElementById('sheet-panel').classList.remove('open');
      });

      // Note auto-save
      let noteTimer = null;
      document.getElementById('q-note-input').addEventListener('input', (e) => {
        const q = this.currentQuestion();
        if (!q) return;
        const text = e.target.value;
        clearTimeout(noteTimer);
        noteTimer = setTimeout(() => {
          this.state.notes[q.id] = { text, updatedAt: Date.now() };
          this.saveState(true);
          document.getElementById('note-saved-tip').classList.remove('hidden');
        }, 450);
      });

      // Wrong book & Favorites controls
      document.getElementById('wrong-filter-chapter').addEventListener('change', () => this.renderWrongList());
      document.getElementById('wrong-filter-source').addEventListener('change', () => this.renderWrongList());
      document.getElementById('chk-auto-remove-wrong').addEventListener('change', (e) => {
        this.state.settings.autoRemoveWrong = e.target.checked;
        this.saveState(false);
      });
      document.getElementById('btn-practice-wrong').addEventListener('click', () => {
        this.startQuiz({ title: '错题本专练', mode: 'practice', ids: this.getFilteredWrongIds() });
      });
      document.getElementById('btn-practice-wrong-rand').addEventListener('click', () => {
        this.startQuiz({ title: '错题随机重练', mode: 'practice', ids: this.shuffle(this.getFilteredWrongIds()) });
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
          msgEl.textContent = `✅ 智能合并成功！当前共收藏 ${this.getFavIds().length} 题，错题本 ${this.getWrongIds().length} 题。`;
          msgEl.className = 'sync-status-msg ok';
          this.toast('跨设备数据合并完成！');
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
            document.getElementById('code-sync-msg').textContent = `✅ 已从 ${file.name} 智能合并收藏夹与错题本！`;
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
      document.getElementById('btn-gist-sync').addEventListener('click', () => this.syncWithGist(false));
      const chkGistAuto = document.getElementById('chk-gist-auto');
      if (chkGistAuto) {
        chkGistAuto.addEventListener('change', (e) => {
          this.syncCfg.gistAuto = e.target.checked;
          saveSyncCfg(this.syncCfg);
        });
      }
      document.getElementById('btn-dav-sync').addEventListener('click', () => this.syncWithWebDAV());

      document.getElementById('btn-reset-progress').addEventListener('click', () => {
        if (!confirm('确定清空已刷题进度？（收藏夹、错题本和笔记都会保留）')) return;
        this.state.answered = {};
        this.saveState(true);
        this.toast('刷题进度已清空');
      });
      document.getElementById('btn-reset-all').addEventListener('click', () => {
        if (!confirm('确定重置全部本地数据（包括收藏夹、错题本和笔记）？此操作不可撤销！')) return;
        this.state = emptyState();
        localStorage.removeItem(LAST_SESSION_KEY);
        this.saveState(false);
        this.applySettings();
        this.toast('本地数据已全部重置');
      });

      // Keyboard shortcuts (Windows desktop)
      document.addEventListener('keydown', (e) => {
        if (this.currentTab !== 'quiz') return;
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) return;
        const key = e.key.toUpperCase();
        const mapNum = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
        if (['A', 'B', 'C', 'D'].includes(key)) {
          this.chooseOption(key);
        } else if (mapNum[key]) {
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

      // Touch swipe gestures on mobile (Android / HarmonyOS)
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
