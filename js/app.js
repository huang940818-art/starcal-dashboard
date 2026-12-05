/* 啟動與分頁。 */

/** 改東西的時候順手更新這個。頁尾會顯示，別人看得出這份還活著。 */
const BUILD = '2026-09-04';

const PANELS = ['overview', 'money', 'agenda', 'memo', 'wall', 'words'];

/**
 * 想法牆需要的最小寬度。
 *
 * **窄螢幕上這一頁沒有意義。** 便利貼的價值是空間關係——把相關的擺一起、
 * 把還不確定的推到角落。一面只有一張半便利貼寬的牆擺不出那個，
 * 剩下的就只是一個比較難用的備忘錄。
 *
 * 所以手機上直接把分頁收起來，不是「做得爛一點」而是「不做」。
 */
const WALL_MIN_WIDTH = 700;
const wallUsable = () => innerWidth >= WALL_MIN_WIDTH;

/** 分頁鈕跟著視窗寬度出現／消失，網址進不去的也擋掉 */
function syncWallTab() {
    const btn = $('#tabs button[data-panel="wall"]');
    if (btn) btn.hidden = !wallUsable();
    if (!wallUsable() && !$('#panel-wall').hidden) showPanel('overview');
}

function showPanel(name) {
    // 從網址（或轉直立之後）進到想法牆，在窄螢幕上一律導回總覽
    if (name === 'wall' && !wallUsable()) name = 'overview';

    for (const p of PANELS) {
        $(`#panel-${p}`).hidden = p !== name;
    }
    for (const b of $$('#tabs button')) {
        b.setAttribute('aria-selected', String(b.dataset.panel === name));
    }
    // 網址記住現在在哪一頁，重整不會跳回總覽
    history.replaceState(null, '', `#${name}`);

    // 換一頁就回到最上面。
    //
    // 這裡本來有個更難看的問題：分頁名稱跟頁面裡的元素 id 撞名
    // （#wall 對上 <div id="wall">、#agenda 對上 <div id="agenda">），
    // 瀏覽器載入時會照 hash 自己捲過去，把上面的工具列整條捲出畫面——
    // 手機上打開想法牆看不到「貼一張」，像那顆按鈕不見了。
    // **光靠這行 scrollTo 擋不住**：瀏覽器在資源載完之後還會再定位一次。
    // 真正的修法是把那兩個元素改名成 #wall-board 和 #agenda-list，
    // 網址維持 #wall / #agenda（存過的連結還能用）。
    scrollTo({ top: 0 });

    // 想法牆要等版面確定才畫得對——牆的寬度是拖曳範圍的上限，
    // 在 hidden 的時候 clientWidth 是 0。
    if (name === 'wall') Wall.render();
    // 接下來那頁在 hidden 的時候不畫（省掉一次沒人看的月曆和課表），
    // 所以切過去的時候要自己補一次。
    if (name === 'agenda') { Agenda.render(); Countdown.render(); }
    if (name === 'words') Words.render();
}

function renderAll() {
    Overview.render();
    Money.render();
    Agenda.render();
    Memo.render();
    Countdown.render();
    Words.render();
    if (!$('#panel-wall').hidden) Wall.render();
}

async function main() {
    const now = new Date();
    $('#today').textContent =
        `${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日　` +
        '日一二三四五六'[now.getDay()].replace(/^/, '週');

    const mode = await Store.init();
    const badge = $('#mode');
    badge.classList.add(mode);
    if (mode === 'local') {
        badge.textContent = '本機資料';
        badge.title = `存在 ${Store.dir}`;
        // 註冊離線快取。**只在本機模式註冊**——公開的展示站不需要，
        // 給陌生人裝一個 service worker 沒有好處。
        // 策略是網路優先（見 sw.js），所以不會有「改了程式卻看到舊版」。
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.register('sw.js').catch(() => {});
        }
    } else if (mode === 'offline') {
        // Mac 沒開，但這台裝置上有上次的快照。
        // **一定要標時間**，不然她會以為看到的是現在的數字。
        const at = Store.snapshotAt ? new Date(Store.snapshotAt) : null;
        const when = at
            ? `${at.getMonth() + 1}/${at.getDate()} ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
            : '上次';
        badge.textContent = `離線・${when} 的資料`;
        badge.title = 'Mac 沒有開，所以連不到真正的資料。'
                    + '這是這台裝置上次成功載入時留下的快照，只能看不能改。'
                    + 'Mac 開機之後重新整理就會拿到最新的。';
    } else {
        // **這個一定要講清楚。** 沒講的話，在作品集上看到的人
        // 會以為自己在看別人的私人帳目。
        badge.textContent = '展示模式・示範資料';
        badge.title = '這是一份編出來的示範資料，存在你自己的瀏覽器裡。'
                    + '怎麼改都不會影響任何人，也碰不到任何私人資料。';
    }

    try {
        await Promise.all([Money.init(), Todo.init(), Cal.init(), Memo.init(),
                           Wall.init(), Timetable.init(), Ke.init(),
                           Countdown.init(), Words.init()]);
        // Prefs 要等 Cal 和 Todo 讀完——「完全空的時候才補預設分類」
        // 這個判斷得先看得到有沒有行程和待辦。
        await Prefs.init();
        await Agenda.init();
    } catch (e) {
        // 讀不出來就整頁停住，**不要顯示一個空的儀表板**——
        // 那看起來跟「你什麼都沒有」一模一樣，接著一存檔就把壞檔覆蓋掉了。
        document.querySelector('main').replaceChildren(
            el('div', { class: 'card' }, [
                el('h2', { text: '資料讀不出來' }),
                el('p', { text: e.message }),
                el('p', { class: 'sub', text: '沒有動任何檔案。修好之後重整就好。'
                                            + '備份在 ~/星歷資料/備份/。' }),
            ]));
        return;
    }

    // 靜態卡片的標題圖示。寫在 HTML 裡的是 data-icon，
    // 實際的 SVG 在這裡補上——那樣 HTML 不會被一堆 path 淹掉。
    for (const h of $$('h2[data-icon]')) {
        h.querySelector('.label')?.prepend(icon(h.dataset.icon));
    }

    $('#build').textContent = BUILD;

    $('#mode').onclick = () => DataBox.open();
    $('#import-file').onchange = e => {
        const file = e.target.files?.[0];
        e.target.value = '';          // 同一個檔連選兩次也要觸發
        if (file) DataBox.import(file);
    };

    for (const b of $$('#tabs button')) {
        b.onclick = () => showPanel(b.dataset.panel);
    }

    $('#arrange-cards').onclick = () => Overview.toggleArrange();

    // 日期和時間欄位：點哪裡都開選擇器。
    //
    // 原生的 date/time 只有右邊那顆小圖示會開選擇器，點在數字上
    // 只能用鍵盤打——而那顆圖示在深色底上幾乎看不見，看起來就是
    // 「這個欄位點了沒反應」。showPicker() 讓整格都能點。
    for (const inp of $$('input[type=date], input[type=time]')) {
        inp.addEventListener('click', () => {
            // 已經開著、或瀏覽器不支援，就讓它照原本的方式運作
            try { inp.showPicker?.(); } catch {}
        });
    }

    syncWallTab();
    addEventListener('resize', syncWallTab);

    const start = location.hash.slice(1);
    showPanel(PANELS.includes(start) ? start : 'overview');

    renderAll();

    // 天氣是附加的東西，**刻意不跟資料一起 await**：
    // 網路慢的時候不該讓整個儀表板等它，抓不到更不該掉進上面那個
    // 「資料讀不出來」的分支——那個分支是為了保護檔案存在的。
    Weather.init().then(() => Overview.render());

    // 假日同理：附加資訊，抓不到就整個不出現（見 js/holidays.js）。
    // 月曆也要重畫——連假的底色是畫在格子上的。
    Holidays.init().then(() => { Overview.render(); Agenda.render(); });
    GCal.init();
    Ics.init();

    // 程式換了就自己更新。展示模式沒有 /api，這支會早退。
    Update.init();

    // 沒寫完的資料在關頁面前送出去
    addEventListener('pagehide', () => Store.flushAll());
    addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') Store.flushAll();
    });

    // Esc 在注音輸入法下比 Ctrl 好按，而且 dialog 本來就吃 Esc。
    // 這裡只多做一件事：在牆上按 Esc 取消 focus，免得繼續打字。
    addEventListener('keydown', e => {
        if (e.key === 'Escape' && document.activeElement?.tagName === 'TEXTAREA') {
            document.activeElement.blur();
        }
    });
}

main();
