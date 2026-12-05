/* 備忘錄。
 *
 * 跟待辦刻意分開。待辦是「要做的事」，有完成與否、有期限；
 * 備忘是「先記下來免得忘記」——車位號碼、店員說的話、突然想到的點子。
 * 這種東西沒有「完成」的概念，硬塞進待辦清單只會讓待辦看起來永遠做不完。
 *
 * 第一行當標題。不另外開一個標題欄位，是因為記東西的時候
 * 沒有人想先想一個標題再開始打字。
 */

const Memo = {
    data: null,
    /** 目前展開的那幾則。
     *
     * 可以同時展開多則，不做成「開一則就關掉別的」——備忘的典型用途是
     * **幾則要對照著看**。強制只能開一則等於強迫人記在腦子裡。
     */
    open: new Set(),

    async init() {
        this.data = await Store.load('備忘');
        this.data.items ??= [];
        // 展示模式：照片在 IndexedDB（js/imgstore.js）。以前存在 data.images 的搬過去
        if (Store.mode === 'demo') {
            await ImgStore.ready();
            if (await ImgStore.adopt(this.data)) this.save();
        }
        $('#add-memo').onclick = () => this.edit(null);

        const tools = $('#m-tools');
        // **按下去的時候不要搶走焦點。** 手機上焦點一離開 textarea 鍵盤就收起來，
        // 選取範圍也跟著不見，等於每按一次都要重新點回去。
        tools.addEventListener('pointerdown', e => {
            if (e.target.closest('button')) e.preventDefault();
        });
        tools.addEventListener('click', e => {
            const b = e.target.closest('button[data-md]');
            if (b) this.applyMd(b.dataset.md);
            if (e.target.closest('button[data-act="photo"]')) $('#m-photo-input').click();
        });

        // 照片：選檔案，或在電腦上直接貼上截圖
        mdImageSrc = ref => this.imageSrc(ref);
        $('#m-photo-input').addEventListener('change', e => {
            const files = [...e.target.files];
            e.target.value = '';           // 同一張再選一次也要觸發
            this.addPhotos(files);
        });
        $('#m-text').addEventListener('paste', e => {
            const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
            if (!files.length) return;
            e.preventDefault();
            this.addPhotos(files);
        });
    },

    /* ── 照片 ──────────────────────────────────────────
     *
     * 備忘裡寫成一行 ![](圖:檔名)。
     *
     * - 連著 Mac：照片傳到 ~/星歷資料/備忘圖/，檔名是內容雜湊（server 算的）。
     *   不塞進 備忘.json——一張好幾 MB，改一個字就要整包重送。
     * - 展示模式：沒有 Mac，照片縮小一點存在瀏覽器的 IndexedDB（js/imgstore.js）。
     *   以前塞在這份資料的 images 裡跟著 localStorage，二十張左右就把 5 MB 撐爆。
     * - Mac 沒開（離線唯讀）：不給加。
     *
     * **上傳前先縮。** 手機原圖 4000 多像素、幾 MB，備忘裡看的是一張卡片寬，
     * 長邊 1600 放大來看也夠清楚了。順便把 HEIC 轉成哪裡都打得開的 JPEG。
     */
    imageSrc(ref) {
        const m = /^圖:([\w.-]+)$/.exec(ref);
        if (!m) return /^https?:\/\//.test(ref) ? ref : null;
        if (Store.mode === 'demo') return ImgStore.get(m[1]) || this.data.images?.[m[1]] || null;
        return `api/${encodeURIComponent('備忘圖')}/${m[1]}`;
    },

    async addPhotos(files) {
        if (!files.length) return;
        if (Store.mode === 'offline') return toast('Mac 沒開，現在不能加照片', true);

        const names = [];
        for (const file of files) {
            try {
                const local = Store.mode === 'local';
                const blob = await this.shrink(file, local ? 1600 : 1000, local ? 0.85 : 0.75);
                if (local) {
                    const res = await fetch(`api/${encodeURIComponent('備忘圖')}`, {
                        method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob,
                    });
                    const data = await res.json().catch(() => ({}));
                    if (!res.ok || !data.name) throw new Error(data.error || `上傳失敗（${res.status}）`);
                    names.push(data.name);
                } else {
                    const id = uid() + '.jpg';
                    await ImgStore.put(id, await ImgStore.blobToDataURL(blob));
                    names.push(id);
                }
            } catch (err) {
                toast(`有一張沒加進去：${err.message}`, true);
            }
        }
        if (names.length) this.insertText(names.map(n => `![](圖:${n})`).join('\n'));
    },

    /** 縮到長邊 max、轉 JPEG。透明的地方墊白，不然 PNG 截圖轉出來是黑底。 */
    async shrink(file, max, quality) {
        let src, url;
        try {
            src = await createImageBitmap(file, { imageOrientation: 'from-image' });
        } catch {
            url = URL.createObjectURL(file);
            src = await new Promise((ok, bad) => {
                const img = new Image();
                img.onload = () => ok(img);
                img.onerror = () => bad(new Error('這個檔案打不開'));
                img.src = url;
            });
        }
        const w0 = src.naturalWidth || src.width, h0 = src.naturalHeight || src.height;
        const k = Math.min(1, max / Math.max(w0, h0));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(w0 * k);
        canvas.height = Math.round(h0 * k);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
        if (url) URL.revokeObjectURL(url);
        src.close?.();
        return new Promise((ok, bad) => canvas.toBlob(
            b => (b ? ok(b) : bad(new Error('轉檔失敗'))), 'image/jpeg', quality));
    },

    /** 在游標的位置插一段，自己一行（前後補換行）。 */
    insertText(text) {
        const ta = $('#m-text');
        const v = ta.value;
        const s = ta.selectionStart ?? v.length, e = ta.selectionEnd ?? v.length;
        const before = s > 0 && v[s - 1] !== '\n' ? '\n' : '';
        const after = v[e] !== undefined && v[e] !== '\n' ? '\n' : '';
        const insert = before + text + after;
        ta.focus();
        ta.setSelectionRange(s, e);
        let ok = false;
        try { ok = document.execCommand('insertText', false, insert); } catch (err) { /* 舊瀏覽器 */ }
        if (!ok || ta.value.slice(s, s + insert.length) !== insert) {
            ta.value = v;
            ta.setRangeText(insert, s, e, 'end');
        }
        const end = s + insert.length;
        ta.setSelectionRange(end, end);
        // 停在預覽的話，馬上重畫讓她看到圖
        if (!$('#m-preview').hidden) this.showPreview(true);
    },

    /** 工具列：把游標所在（或選起來）的那幾行套上格式；已經有了就拿掉。 */
    applyMd(kind) {
        const ta = $('#m-text');
        const v = ta.value;
        let s = ta.selectionStart, e = ta.selectionEnd;

        let insert, from, to, selA, selB;

        if (kind === 'bold') {
            const mid = v.slice(s, e);
            if (v.slice(s - 2, s) === '**' && v.slice(e, e + 2) === '**') {
                // 已經是粗體 → 拿掉
                from = s - 2; to = e + 2; insert = mid;
                selA = s - 2; selB = e - 2;
            } else if (/^\*\*[\s\S]*\*\*$/.test(mid) && mid.length >= 4) {
                from = s; to = e; insert = mid.slice(2, -2);
                selA = s; selB = s + insert.length;
            } else {
                from = s; to = e; insert = `**${mid}**`;
                // 沒選字的話游標停在兩組星號中間，直接打就是粗體
                selA = s + 2; selB = s + 2 + mid.length;
            }
        } else if (kind === 'hr') {
            const lineStart = v.lastIndexOf('\n', s - 1) + 1;
            const atEmptyLine = v.slice(lineStart, s).trim() === '' && (v[e] === undefined || v[e] === '\n');
            insert = (atEmptyLine ? '' : '\n') + '---\n';
            from = s; to = e;
            selA = selB = s + insert.length;
        } else {
            // 以行為單位：從第一行行首到最後一行行尾
            from = v.lastIndexOf('\n', s - 1) + 1;
            if (e > s && v[e - 1] === '\n') e--;   // 選到下一行行首不算那一行
            to = v.indexOf('\n', e);
            if (to === -1) to = v.length;
            const lines = v.slice(from, to).split('\n');

            const re = {
                h: /^#{1,6}\s+/,
                ul: /^\s*[-*+]\s+/,
                ol: /^\s*\d+[.、)]\s+/,
                quote: /^>\s?/,
            }[kind];
            const strip = l => l.replace(/^#{1,6}\s+|^\s*[-*+]\s+|^\s*\d+[.、)]\s+|^>\s?/, '');
            // 有內容的每一行都已經是這個格式 → 拿掉；否則全部換成這個格式
            const filled = lines.filter(l => l.trim());
            const allHave = filled.length > 0 && filled.every(l => re.test(l));

            let n = 0;
            const out = lines.map(l => {
                if (allHave) return l.replace(re, '');
                if (!l.trim() && lines.length > 1) return l;
                const body = strip(l);
                if (kind === 'h') return `## ${body}`;
                if (kind === 'ul') return `- ${body}`;
                if (kind === 'ol') return `${++n}. ${body}`;
                return `> ${body}`;
            });
            insert = out.join('\n');
            if (lines.length === 1) {
                // 單行：游標維持在原本那個字後面
                const shift = insert.length - (to - from);
                selA = selB = Math.max(from, ta.selectionEnd + shift);
                if (!lines[0].trim()) selA = selB = from + insert.length;
            } else {
                selA = from; selB = from + insert.length;
            }
        }

        ta.focus();
        ta.setSelectionRange(from, to);
        // execCommand 才會進瀏覽器的復原紀錄（按錯可以 ⌘Z）；不支援的再退回 setRangeText
        let ok = false;
        try { ok = document.execCommand('insertText', false, insert); } catch (err) { /* 舊瀏覽器 */ }
        if (!ok || ta.value.slice(from, from + insert.length) !== insert) {
            ta.value = v;
            ta.setRangeText(insert, from, to, 'end');
        }
        ta.setSelectionRange(selA, selB);
    },

    save() { Store.save('備忘'); },

    sorted() {
        return [...this.data.items].sort((a, b) => {
            if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
            return (b.updatedAt || 0) - (a.updatedAt || 0);
        });
    },

    titleOf(text) {
        // 第一行當標題，但要去掉 Markdown 的記號——第一行常常寫成
        // 「# 碩士班四校總覽」，標題列上直接印出井字號很醜。
        const first = (text.split('\n')[0] || '').trim();
        const clean = this.photoWord(first)
            .replace(/^#{1,6}\s*/, '')
            .replace(/\*\*(.+?)\*\*/g, '$1')
            .trim();
        return clean || '（空白）';
    },

    /** 攤開來要顯示的內文：把當標題的那一行拿掉，不然標題會出現兩次。 */
    bodyOf(text) {
        return text.split('\n').slice(1).join('\n').replace(/^\s+/, '');
    },

    /** 清單上不要印出 ![](圖:a1b2…)，換成看得懂的字 */
    photoWord(s) {
        return s.replace(/!\[[^\]]*\]\([^)\s]+\)/g, '［照片］');
    },

    previewOf(text) {
        const rest = this.photoWord(text.split('\n').slice(1).join(' ')).trim();
        return rest.length > 90 ? rest.slice(0, 90) + '…' : rest;
    },

    render() {
        const box = $('#memo-list');
        clear(box);

        const items = this.sorted();
        if (!items.length) {
            box.append(el('div', { class: 'empty' }, [
                icon('memo', 26), '還沒有備忘',
                el('div', { class: 'hint', text: '車位號碼、店員說的話、突然想到的點子' }),
            ]));
            return;
        }

        for (const m of items) {
            const open = this.open.has(m.id);
            box.append(el('div', { class: 'memo-item' + (open ? ' open' : '') }, [
                // 點標題是「展開來看」，不是「進去編輯」。
                //
                // 原本點一下開的是編輯對話框——她只是想讀，卻被丟進一個
                // 裝滿 ** 和 > 的純文字方框，而且那些備忘有 45–63 行。
                // 她說「要點開來看很麻煩，版面也不好看」，兩件事是同一個原因。
                el('div', {
                    class: 'memo-row',
                    role: 'button',
                    tabindex: '0',
                    'aria-expanded': String(open),
                    onclick: () => this.toggle(m.id),
                    onkeydown: e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            this.toggle(m.id);
                        }
                    },
                }, [
                    el('div', { class: 'memo-caret', text: open ? '▾' : '▸' }),
                    el('div', { class: 'grow' }, [
                        el('div', { class: 'memo-title' + (open ? '' : ' ellipsis') },
                            [m.pinned ? '📌 ' : '', this.titleOf(m.text)].join('')),
                        // 展開的時候不重複顯示預覽——下面就是全文了
                        !open && this.previewOf(m.text)
                            ? el('div', { class: 'memo-preview ellipsis', text: this.previewOf(m.text) })
                            : null,
                    ]),
                    el('div', { class: 'memo-date', text: relativeDay(ymd(new Date(m.updatedAt || Date.now()))) }),
                    // 清單上直接一顆刪除。原本要「展開→編輯→刪除」三步，
                    // 她說要更方便刪。不問確定，給復原（見 util.js 的 toastAction）。
                    el('button', {
                        type: 'button', class: 'memo-del', title: '刪除', 'aria-label': '刪除這則備忘',
                        text: '×',
                        onclick: e => { e.stopPropagation(); this.remove(m); },
                        onkeydown: e => e.stopPropagation(),
                    }),
                ]),
                open
                    ? el('div', { class: 'memo-body' }, [
                        renderMarkdown(this.bodyOf(m.text)),
                        el('div', { class: 'memo-actions' }, [
                            el('button', {
                                type: 'button', class: 'btn small', text: '編輯',
                                onclick: e => { e.stopPropagation(); this.edit(m); },
                            }),
                            el('button', {
                                type: 'button', class: 'btn small ghost',
                                text: m.pinned ? '取消釘選' : '釘選',
                                onclick: e => {
                                    e.stopPropagation();
                                    m.pinned = !m.pinned;
                                    // 釘選不是「改內容」，不該把它推到最上面——
                                    // updatedAt 留著（跟 edit() 同一個道理）
                                    this.save();
                                    this.render();
                                },
                            }),
                            el('button', {
                                type: 'button', class: 'btn small ghost danger', text: '刪除',
                                onclick: e => { e.stopPropagation(); this.remove(m); },
                            }),
                            el('button', {
                                type: 'button', class: 'btn small ghost', text: '收起來',
                                onclick: e => { e.stopPropagation(); this.toggle(m.id); },
                            }),
                        ]),
                      ])
                    : null,
            ]));
        }
    },

    /** 刪掉一則，留一顆復原。放回原本的物件，id、建立時間、釘選都不變。 */
    remove(m) {
        const before = this.data.items.length;
        this.data.items = this.data.items.filter(x => x.id !== m.id);
        if (this.data.items.length === before) return;
        this.open.delete(m.id);
        this.save();
        this.render();
        Overview.render();
        toastAction(`刪掉「${this.titleOf(m.text)}」`, '復原', () => {
            if (this.data.items.some(x => x.id === m.id)) return;
            this.data.items.push(m);
            this.save();
            this.render();
            Overview.render();
        });
    },

    toggle(id) {
        if (this.open.has(id)) this.open.delete(id);
        else this.open.add(id);
        this.render();
    },

    /* 編輯框和預覽二選一。
     *
     * **不做左右並排的即時預覽。** 這張對話框在手機上只有一欄寬，
     * 拆成兩半等於兩邊都不能用；而且備忘多半是「打完就存」，
     * 不是需要邊寫邊校版的東西。要看的時候按一下就好。
     */
    showPreview(on) {
        const box = $('#m-preview');
        $('#m-edit-wrap').hidden = on;
        box.hidden = !on;
        $('#m-preview-btn').textContent = on ? '回到編輯' : '預覽';

        if (!on) return;
        clear(box);
        const text = $('#m-text').value.trim();
        if (!text) {
            box.append(el('div', { class: 'empty-preview', text: '還沒有內容' }));
            return;
        }
        // 第一行是標題。清單那邊把它畫在標題列上，這裡沒有那一列，
        // **所以要自己補一行**——不補的話預覽會少掉第一行，看起來像吃字。
        box.append(el('div', { class: 'preview-title', text: this.titleOf(text) }));
        box.append(renderMarkdown(this.bodyOf(text)));
    },

    edit(m) {
        const isNew = !m;
        m = m || { id: uid(), text: '', pinned: false, createdAt: Date.now(), updatedAt: Date.now() };

        $('#dlg-memo-title').textContent = isNew ? '新增備忘' : '備忘';
        $('#m-text').value = m.text;
        $('#m-pinned').checked = !!m.pinned;
        $('#m-delete').hidden = isNew;

        // **每次打開都回到編輯狀態。** 上次關掉的時候停在預覽，
        // 下次點「編輯」卻看到一個不能打字的畫面，會以為壞掉了。
        this.showPreview(false);

        const dlg = openDialog('#dlg-memo');

        // **游標放開頭，畫面捲到最上面。** openDialog 會 focus 這個 textarea，
        // 而瀏覽器把游標擺在結尾——打開一則長備忘，第一眼看到的是最後一行。
        // 那不是「開始編輯」該有的位置。
        setTimeout(() => {
            const ta = $('#m-text');
            try { ta.setSelectionRange(0, 0); } catch (e) { /* 舊瀏覽器 */ }
            ta.scrollTop = 0;
        }, 50);

        $('#m-preview-btn').onclick = () => this.showPreview($('#m-preview').hidden);

        $('#m-save').onclick = () => {
            const text = $('#m-text').value.trim();
            if (!text) return toast('空的備忘留著沒有用', true);

            const changed = text !== m.text;
            m.text = text;
            m.pinned = $('#m-pinned').checked;
            // **只有內容變了才動 updatedAt。** 只是點開來看一眼就把它推到最上面，
            // 排序就失去意義了。
            if (changed || isNew) m.updatedAt = Date.now();

            if (isNew) this.data.items.push(m);
            this.save();
            dlg.close();
            this.render();
            Overview.render();
        };

        $('#m-delete').onclick = () => {
            dlg.close();
            this.remove(m);
        };
    },
};
