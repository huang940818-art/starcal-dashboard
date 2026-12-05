/* 展示模式的照片（備忘、想法牆共用）。
 *
 * 2026-12-06 從 localStorage 搬到 IndexedDB。
 *
 * **為什麼要搬：** 原本照片轉成 data URL 塞在 備忘／便利貼 那份資料的 images 裡，
 * 跟著 localStorage 存。一張縮過的照片 base64 後還有 150–250 KB，
 * 整個網站的 localStorage 大約只有 5 MB，二十張左右就滿了——
 * 滿了之後不是「照片加不進去」而已，**整份備忘都存不起來，連打的字都會不見**。
 * IndexedDB 的額度是硬碟的一部分（幾百 MB 起跳），照片放這裡，
 * localStorage 只剩文字，兩邊互不拖累。
 *
 * 形狀：一個 store，鍵是檔名（uid().jpg），值是 data URL 字串。
 * 存 data URL 不存 Blob：匯出檔直接放得進 JSON，<img src> 也不用管 objectURL 什麼時候放掉。
 *
 * 開頁面時一次讀進記憶體（map），之後畫畫面都是同步查表——
 * md.js 和便利貼的 <img src> 都是同步拿的，改成非同步要動太多地方。
 *
 * 連著 Mac（本機模式）不會用到這裡：照片在 ~/星歷資料/備忘圖/。
 */

const ImgStore = {
    ok: false,           // IndexedDB 開得起來嗎（很舊的無痕視窗會開不起來）
    map: new Map(),
    _ready: null,
    _db: null,

    /** 開資料庫、把全部照片讀進記憶體。重複呼叫只會做一次。 */
    ready() {
        this._ready ??= new Promise(resolve => {
            let req;
            try { req = indexedDB.open('星歷照片', 1); } catch { return resolve(false); }
            req.onupgradeneeded = () => req.result.createObjectStore('images');
            req.onerror = () => resolve(false);
            req.onsuccess = () => {
                this._db = req.result;
                const store = this._tx('readonly');
                const keys = store.getAllKeys();
                const vals = store.getAll();
                vals.onsuccess = () => {
                    keys.result.forEach((k, i) => this.map.set(k, vals.result[i]));
                    this.ok = true;
                    resolve(true);
                };
                vals.onerror = () => resolve(false);
            };
        });
        return this._ready;
    },

    _tx(mode) { return this._db.transaction('images', mode).objectStore('images'); },

    _done(store) {
        return new Promise((ok, bad) => {
            store.transaction.oncomplete = () => ok();
            store.transaction.onerror = () => bad(store.transaction.error);
            store.transaction.onabort = () => bad(store.transaction.error || new Error('存照片被中斷'));
        });
    },

    get(id) { return this.map.get(id) || null; },

    /** 一次存好幾張：{ 檔名: dataURL } */
    async putMany(obj) {
        const entries = Object.entries(obj || {}).filter(([k, v]) => k && typeof v === 'string');
        if (!entries.length) return 0;
        if (!(await this.ready())) throw new Error('這個瀏覽器不能存照片');
        const store = this._tx('readwrite');
        for (const [k, v] of entries) store.put(v, k);
        await this._done(store);
        for (const [k, v] of entries) this.map.set(k, v);
        return entries.length;
    },

    put(id, dataUrl) { return this.putMany({ [id]: dataUrl }); },

    async clear() {
        this.map.clear();
        if (!(await this.ready())) return;
        const store = this._tx('readwrite');
        store.clear();
        await this._done(store);
    },

    /** 匯出用：全部照片 { 檔名: dataURL } */
    all() { return Object.fromEntries(this.map); },

    /**
     * 舊資料搬家：data.images（以前塞在 localStorage 的照片）搬進 IndexedDB，
     * 搬成功才從 data 拿掉。回傳 true＝data 有變，呼叫的人要存檔。
     * 搬失敗就原樣留著——畫面還是照得到（get 找不到時呼叫端會退回 data.images）。
     */
    async adopt(data) {
        if (!data?.images || !Object.keys(data.images).length) {
            if (data && 'images' in data) { delete data.images; return true; }
            return false;
        }
        try {
            await this.putMany(data.images);
            delete data.images;
            return true;
        } catch {
            return false;
        }
    },

    blobToDataURL(blob) {
        return new Promise((ok, bad) => {
            const r = new FileReader();
            r.onload = () => ok(r.result);
            r.onerror = () => bad(r.error);
            r.readAsDataURL(blob);
        });
    },
};
