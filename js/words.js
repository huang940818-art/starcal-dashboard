/* 單字（2026-11-13 她說「網頁版星歷加入背單字，要可以自行增新的」，
 * 同一天又說「網頁放單字就好不要放句子」）。
 *
 * 照 App 的單字本做（~/專案/個人總覽/Overview/Views/WordsView.swift），但只放字：
 *   - 內建的是星星單字 App 那份日常單字（js/words-data.js），依情境分類
 *   - 自己加的排最前面，那才是真的想背的；只要英文和中文
 *   - 背誦：先看英文想一下，翻開才給「記得／忘了」——先給選項的話人會直接按記得跳過去
 *   - 熟練度四級、升降規則跟 App 的 WordProgress.review 一樣
 *   - 每個字都能聽（瀏覽器內建的 speechSynthesis，美式、慢一點）
 *
 * 進度和自己加的存在 ~/星歷資料/單字.json，跟 App 的**不同步**。
 *
 * 資料形狀：
 *   items:    自己加的 [{ id, english, chinese, status, lastReviewed, createdAt, updatedAt }]
 *   progress: 內建單字的進度 { "<英文>": { status, lastReviewed, updatedAt } }
 */

const WORD_STATUS = ['還沒背', '不熟', '普通', '熟了'];
const WORD_COLORS = ['var(--text-3)', 'var(--alert)', 'var(--warn)', 'var(--good)'];

const Words = {
    data: null,
    filter: null,        // null＝全部，否則 0–3
    category: null,      // null＝全部分類
    limit: 200,          // 清單一次畫幾個。內建有三千多字，全畫手機會卡
    revealedToday: false,
    study: null,         // { cards, index, revealed, remembered }

    async init() {
        this.data = await Store.load('單字');
        this.data.items ??= [];
        this.data.progress ??= {};
        $('#add-word').onclick = () => this.edit(null);
        $('#start-study').onclick = () => this.startStudy();
        $('#w-save').onclick = () => this.saveEdit();
        $('#w-delete').onclick = () => this.deleteEdit();
        $('#study-reveal').onclick = () => this.reveal();
        $('#study-yes').onclick = () => this.answer(true);
        $('#study-no').onclick = () => this.answer(false);
        $('#study-speak').replaceChildren(icon('speaker', 20));
        $('#study-speak').onclick = () => { const c = this.currentCard(); if (c) this.speak(c.english); };
    },

    save() { Store.save('單字'); },

    /* ── 念出來 ─────────────────────────────────────── */

    voice() {
        const vs = speechSynthesis.getVoices().filter(v => v.lang && v.lang.replace('_', '-').startsWith('en-US'));
        // 有好聽一點的就挑（Samantha 是 Mac／iPhone 的預設美式女聲）
        return vs.find(v => /Samantha/.test(v.name)) || vs.find(v => v.localService) || vs[0] || null;
    },

    speak(text) {
        if (!text || !('speechSynthesis' in window)) {
            if (text) toast('這個瀏覽器不會念', true);
            return;
        }
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'en-US';
        const v = this.voice();
        if (v) u.voice = v;
        u.rate = 0.9;
        speechSynthesis.speak(u);
    },

    speakButton(text) {
        return el('button', {
            type: 'button', class: 'btn small ghost word-speak', title: '念出來', 'aria-label': '念出來',
            onclick: (e) => { e.stopPropagation(); this.speak(text); },
        }, [icon('speaker', 18)]);
    },

    /** 今天的字：從 1970-01-01 算起第幾天，對內建單字取模。同一天固定同一個字 */
    builtinFlat() {
        return WORDS_BUILTIN.flatMap(c => c.words.map(w => ({ ...w, category: c.name })));
    },

    todayWord(day = todayStr()) {
        const d = parseYmd(day);
        const days = Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(1970, 0, 1)) / 86400000);
        const list = this.builtinFlat();
        return list[((days % list.length) + list.length) % list.length];
    },

    /* ── 卡片 ─────────────────────────────────────── */

    cards() {
        const custom = this.data.items
            .filter(i => (i.english || '').trim() && (i.chinese || '').trim())
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
            .map(i => ({ key: 'c' + i.id, custom: i, english: i.english, chinese: i.chinese,
                         category: '自己加的', status: i.status || 0, lastReviewed: i.lastReviewed || '' }));
        const builtIn = this.builtinFlat().map(w => {
            const p = this.data.progress[w.en] || {};
            return { key: 'b' + w.en, id: w.en, english: w.en, chinese: w.zh, category: w.category,
                     status: p.status || 0, lastReviewed: p.lastReviewed || '' };
        });
        return [...custom, ...builtIn];
    },

    shown() {
        return this.cards().filter(c =>
            (this.filter === null || c.status === this.filter)
            && (this.category === null || c.category === this.category));
    },

    /* ── 畫 ───────────────────────────────────────── */

    render() {
        if (!this.data) return;
        this.renderToday();

        const all = this.cards();
        const counts = [0, 0, 0, 0];
        for (const c of all) counts[c.status]++;
        const chips = $('#word-counts');
        clear(chips);
        WORD_STATUS.forEach((name, s) => {
            chips.append(el('button', {
                type: 'button', class: 'word-chip' + (this.filter === s ? ' on' : ''),
                onclick: () => { this.filter = this.filter === s ? null : s; this.limit = 200; this.render(); },
            }, [el('b', { text: String(counts[s]) }), el('span', { text: name })]));
        });

        // 分類：全部＋自己加的（有的話）＋內建的分級（多益、高中 6–3 級）
        const cats = $('#word-cats');
        clear(cats);
        const names = [null, ...(this.data.items.length ? ['自己加的'] : []), ...WORDS_BUILTIN.map(c => c.name)];
        for (const n of names) {
            cats.append(el('button', {
                type: 'button', class: 'word-cat' + (this.category === n ? ' on' : ''), text: n ?? '全部',
                onclick: () => { this.category = n; this.limit = 200; this.render(); },
            }));
        }

        const rows = this.shown();
        $('#start-study').textContent = `開始背誦（${rows.length}）`;
        $('#start-study').disabled = !rows.length;

        const box = $('#word-list');
        clear(box);
        if (!rows.length) {
            box.append(el('div', { class: 'empty', text: '沒有符合的' }));
            return;
        }
        for (const c of rows.slice(0, this.limit)) {
            box.append(el('div', {
                class: 'word-row' + (c.custom ? ' editable' : ''),
                onclick: c.custom ? () => this.edit(c.custom) : null,
            }, [
                el('span', { class: 'word-dot', style: `background:${WORD_COLORS[c.status]}` }),
                el('div', { class: 'grow' }, [
                    el('div', { class: 'word-en' }, [
                        c.english,
                        c.custom ? el('span', { class: 'word-tag', text: '自己加的' }) : null,
                    ]),
                    el('div', { class: 'sub ellipsis', text: c.chinese }),
                ]),
                el('span', { class: 'sub', text: WORD_STATUS[c.status] }),
                this.speakButton(c.english),
            ]));
        }
        if (rows.length > this.limit) {
            box.append(el('button', {
                type: 'button', class: 'btn ghost word-more',
                onclick: () => { this.limit += 200; this.render(); },
            }, [`還有 ${rows.length - this.limit} 個，再顯示 ${Math.min(200, rows.length - this.limit)} 個`]));
        }
    },

    renderToday() {
        const w = this.todayWord();
        const box = $('#word-today');
        clear(box);
        const toggle = () => { this.revealedToday = !this.revealedToday; this.renderToday(); };
        // box.append 不像 el() 會跳過 null，會真的印出「null」——先濾掉
        box.append(...[
            el('div', { class: 'word-today-en', onclick: toggle }, [w.en]),
            this.revealedToday ? el('div', { class: 'word-today-zh', text: w.zh }) : null,
            el('div', { class: 'word-today-actions' }, [
                this.speakButton(w.en),
                el('button', { type: 'button', class: 'btn small ghost', onclick: toggle },
                   [this.revealedToday ? '蓋起來' : '看中文']),
            ]),
        ].filter(Boolean));
    },

    /* ── 背誦 ─────────────────────────────────────── */

    /** 跟 App 的 studyOrder 一樣：不熟 → 還沒背 → 普通 → 熟了，同一級裡越久沒複習越前面 */
    startStudy() {
        const rank = s => (s === 1 ? 0 : s === 0 ? 1 : s);
        const cards = this.shown().sort((a, b) =>
            rank(a.status) - rank(b.status) || String(a.lastReviewed).localeCompare(String(b.lastReviewed)));
        if (!cards.length) return;
        this.study = { cards, index: 0, revealed: false, remembered: 0 };
        this.renderStudy();
        openDialog('#dlg-word-study');
    },

    currentCard() {
        const s = this.study;
        return s && s.index < s.cards.length ? s.cards[s.index] : null;
    },

    renderStudy() {
        const s = this.study, c = this.currentCard();
        const done = !c;
        $('#study-count').textContent = done ? '' : `${s.index + 1} / ${s.cards.length}`;
        $('#study-card').hidden = done;
        $('#study-done').hidden = !done;
        if (done) {
            $('#study-done').textContent = `背完了，記得 ${s.remembered} / ${s.cards.length}`;
            $('#study-answers').hidden = true;
            $('#study-reveal').hidden = true;
            return;
        }
        $('#study-en').textContent = c.english;
        $('#study-back').hidden = !s.revealed;
        $('#study-zh').textContent = c.chinese;
        $('#study-reveal').hidden = s.revealed;
        $('#study-answers').hidden = !s.revealed;
    },

    reveal() {
        if (!this.study) return;
        this.study.revealed = true;
        this.renderStudy();
    },

    /** 升降跟 App 的 review(remembered:) 一樣：記得往上一級（最多熟了），忘了直接回不熟 */
    answer(ok) {
        const c = this.currentCard();
        if (!c) return;
        const next = ok ? Math.min(c.status + 1, 3) : 1;
        const now = stamp();
        if (c.custom) {
            Object.assign(c.custom, { status: next, lastReviewed: now, updatedAt: now });
        } else {
            this.data.progress[c.id] = { status: next, lastReviewed: now, updatedAt: now };
        }
        this.save();
        if (ok) this.study.remembered++;
        this.study.index++;
        this.study.revealed = false;
        this.renderStudy();
        this.render();
    },

    /* ── 自己加 ───────────────────────────────────── */

    editing: null,

    edit(item) {
        this.editing = item;
        $('#dlg-word-title').textContent = item ? '改這個字' : '加一個字';
        $('#w-en').value = item?.english || '';
        $('#w-zh').value = item?.chinese || '';
        $('#w-delete').hidden = !item;
        openDialog('#dlg-word');
        $('#w-en').focus();
    },

    saveEdit() {
        const english = $('#w-en').value.trim(), chinese = $('#w-zh').value.trim();
        if (!english || !chinese) {
            toast('英文和中文都要填', true);
            return;
        }
        const now = stamp();
        const fields = { english, chinese, updatedAt: now };
        if (this.editing) {
            Object.assign(this.editing, fields);
        } else {
            this.data.items.push({ id: uid(), status: 0, lastReviewed: '', createdAt: now, ...fields });
        }
        this.save();
        $('#dlg-word').close();
        this.render();
    },

    deleteEdit() {
        if (!this.editing) return;
        const gone = this.editing;
        this.data.items = this.data.items.filter(i => i !== gone);
        this.save();
        $('#dlg-word').close();
        this.render();
        toastAction('刪掉了', '復原', () => { this.data.items.push(gone); this.save(); this.render(); });
    },
};
