// Made-up X and Threads pages: the markup of a post on each site with invented authors, words and addresses.
// A page that opens a "show more" waits for the flow to call `finishExpanding()` in it.
const X_EPOCH = 1_288_834_974_657n;
const xId = (time) => String((BigInt(Date.parse(time)) - X_EPOCH) << 22n);

const page = (body, script = '') => `<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>示意網站</title>
<body style="font:15px/1.5 sans-serif;width:600px;margin:0 auto"><main>${body}</main><script>${script}</script></body></html>`;
const picture = (src, { width = 300, height = 180, alt = '', srcset = '' } = {}) => (
  `<img src="${src}" srcset="${srcset}" alt="${alt}" style="display:block;width:${width}px;height:${height}px;background:#9ab">`
);

const xPicture = (name, alt = 'Image') => picture(`https://pbs.twimg.com/media/${name}?format=jpg&name=small`, { alt });
const xLarge = (name) => `https://pbs.twimg.com/media/${name}?format=jpg&name=large`;
const xName = ({ handle, name }, id) => `<div><a href="/${handle}"><img alt="@${handle}" src="https://pbs.twimg.com/profile_images/${handle}.jpg" style="width:40px;height:40px"></a>
  <span><a href="/${handle}"><div dir="auto">${name}</div></a></span><span><a href="/${handle}"><span dir="ltr">@${handle}</span></a></span>
  ${id ? `<span><a href="/${handle}/status/${id}">12月20日</a></span>` : ''}<button aria-label="More"><svg></svg></button></div>`;
const xPost = (author, id, text, { before = '', after = '', more = '' } = {}) => `<article data-post="${id ?? ''}">${before}<div>${xName(author, id)}
  <div dir="auto" lang="zh" style="white-space:pre-wrap">${text}</div>${more}${after}
  <div role="group"><button><span>8</span></button></div></div></article>`;
const xQuote = (author, id, text, after = '') => `<article>${xName(author, id)}<div dir="auto" lang="zh">${text}</div>${after}</article>`;
const xVideo = '<div><video poster="https://pbs.twimg.com/amplify_video_thumb/7/img/cover.jpg" style="width:300px;height:180px"></video></div>';
const xMore = '<button onclick="window.pressed=true"><span>顯示更多</span></button>';

const lantern = { handle: 'lantern_notes', name: '燈籠魚筆記' };
const tide = { handle: 'tide_reader', name: '潮汐讀者' };
const reef = { handle: 'reef_archive', name: '珊瑚礁檔案' };
const brand = { handle: 'sample_kettle', name: '範例水壺' };

const X = {
  question: xId('2026-12-20T00:30:00.000Z'),
  first: xId('2026-12-20T01:00:00.000Z'),
  second: xId('2026-12-20T01:01:00.000Z'),
  third: xId('2026-12-20T01:02:00.000Z'),
  reply: xId('2026-12-20T02:00:00.000Z'),
  answer: xId('2026-12-20T02:10:00.000Z'),
  quoted: xId('2026-12-18T09:00:00.000Z'),
  plain: xId('2026-12-21T03:00:00.000Z'),
  article: xId('2026-12-22T04:00:00.000Z'),
  stuck: xId('2026-12-23T05:00:00.000Z'),
  leaving: xId('2026-12-24T06:00:00.000Z'),
  empty: xId('2026-12-25T07:00:00.000Z'),
};
const xUrl = ({ handle }, id) => `https://x.com/${handle}/status/${id}`;

const firstStart = '深海觀測站的紀錄整理好了。';
const firstRest = '\n\n重點一：水溫沒有變。\n重點二：聲音變多了 🐟';
const first = (open) => xPost(lantern, X.first, `<span>${firstStart}${open ? firstRest : ''}</span>`, { more: open ? '' : xMore });
const second = xPost(lantern, X.second, '<span>這是水溫的圖。</span>', {
  after: `<div>${xPicture('chart-a')}${xPicture('chart-b')}</div>${xQuote(reef, X.quoted, '<span>原始數據在這裡。</span>', xPicture('quoted'))}`,
});
const ad = xPost(brand, null, '<span>新款水壺上市</span>', { before: '<div><span>廣告</span></div>' });
const third = xPost(lantern, X.third, '<span>最後附上影片。</span>', { after: xVideo });
// External: a form's field named like a DOM method takes that method's place on the form, so reading this reply throws.
const unreadable = '<form><input name="closest" type="hidden">回覆欄</form>';
const others = `${xPost(tide, X.reply, '<span>謝謝整理！</span>', { after: unreadable })}${xPost(lantern, X.answer, '<span>不客氣</span>')}
  <h2>探索更多</h2>${xPost(lantern, xId('2026-12-01T00:00:00.000Z'), '<span>不相干的推薦</span>')}`;

const xPages = {
  thread: {
    url: xUrl(lantern, X.second),
    // Redrawing the list takes the question and the quoting post off the page after they have been read.
    html: page(`${xPost(tide, X.question, '<span>有人整理過紀錄嗎？</span>')}${first(false)}${second}${ad}`,
      `window.finishExpanding=()=>{document.querySelector('main').innerHTML=${JSON.stringify(first(true) + ad + third + others)}}`),
    expected: {
      id: `x:${X.first}`, sourceUrl: xUrl(lantern, X.first), publisher: { id: 'lantern_notes', name: '燈籠魚筆記' }, publishedAt: '2026-12-20T01:00:00.000Z',
      title: firstStart, contentExtent: 'full',
      bodyMarkdown: [
        `回覆：[對方的貼文](${xUrl(tide, X.question)})`, firstStart, '重點一：水溫沒有變。\\\n重點二：聲音變多了 🐟',
        '這是水溫的圖。', `[圖片 1](${xLarge('chart-a')}) [圖片 2](${xLarge('chart-b')})`,
        '最後附上影片。', `[影片](${xUrl(lantern, X.third)})`,
        `> 珊瑚礁檔案 · [原貼文](${xUrl(reef, X.quoted)})\n>\n> 原始數據在這裡。\n>\n> [圖片](${xLarge('quoted')})`,
      ].join('\n\n'),
    },
  },
  plain: {
    url: xUrl(reef, X.plain),
    html: page(xPost(reef, X.plain, `<span>年度報告 </span><a href="https://t.co/a1"><span style="font-size:0">https://</span>example.com/repo<span style="font-size:0">rts/2026</span><span>…</span></a>`)
      + xPost(tide, X.reply, '<span>收到</span>')),
    expected: {
      id: `x:${X.plain}`, sourceUrl: xUrl(reef, X.plain), publisher: { id: 'reef_archive', name: '珊瑚礁檔案' }, publishedAt: '2026-12-21T03:00:00.000Z',
      contentExtent: 'full', bodyMarkdown: '年度報告 <https://example.com/reports/2026>',
    },
  },
  article: {
    url: `https://x.com/${lantern.handle}/article/${X.article}`,
    html: page(`<div>${xPicture('cover', 'Article cover image')}<h1 dir="auto">深海聲音的一年</h1><div><a href="/${lantern.handle}"><span>燈籠魚筆記</span></a></div>
      <div><p dir="auto">第一段文字。</p>${xPicture('middle')}<h2 dir="auto">方法</h2><ul><li>放下水聽器</li><li>每天記錄</li></ul></div></div>
      ${xPost(tide, X.reply, '<span>好文</span>')}`),
    expected: {
      id: `x:${X.article}`, sourceUrl: xUrl(lantern, X.article), publisher: { id: 'lantern_notes', name: '燈籠魚筆記' }, publishedAt: '2026-12-22T04:00:00.000Z',
      title: '深海聲音的一年', contentExtent: 'full',
      bodyMarkdown: [`[圖片](${xLarge('cover')})`, '第一段文字。', `[圖片](${xLarge('middle')})`, '方法', '\\- 放下水聽器', '\\- 每天記錄'].join('\n\n'),
    },
  },
  stuck: {
    url: xUrl(lantern, X.stuck),
    html: page(xPost(lantern, X.stuck, '<span>只讀得到開頭的一則</span>', { more: '<button onclick="this.remove()"><span>顯示更多</span></button>' })),
    expected: { id: `x:${X.stuck}`, contentExtent: 'partial', bodyMarkdown: '只讀得到開頭的一則' },
  },
  leaving: {
    url: xUrl(lantern, X.leaving),
    html: page(xPost(lantern, X.leaving, '<span>讀到一半就換頁</span>', { more: xMore }),
      `window.openAnotherPost=()=>{history.pushState(null,'',${JSON.stringify(xUrl(reef, X.plain))});document.querySelector('main').innerHTML=${JSON.stringify(xPost(reef, X.plain, '<span>另一則</span>'))}}`),
  },
  empty: { url: xUrl(lantern, X.empty), html: page(xPost(lantern, X.empty, '')) },
  feed: { url: 'https://x.com/home', html: page(first(false) + second) },
};

const threadsPicture = (name) => {
  const at = (size) => `https://cdn.example.com/v/${name}.jpg?stp=s${size}&oe=1`;
  return { html: `<div><div role="button"><picture>${picture(at(320), { alt: '可能是海的圖像', srcset: [320, 1080, 3000].map((size) => `${at(size)} ${size}w`).join(',') })}</picture></div></div>`, large: at(1080) };
};
const threadsPost = (handle, code, time, body) => `<div data-pressable-container="true"><div>
  <a href="/@${handle}"><img alt="${handle}" src="https://cdn.example.com/avatar.jpg" style="width:40px;height:40px"></a>
  <a href="/@${handle}"><span dir="auto">${handle}</span></a><span dir="auto"><a href="/@${handle}/post/${code}"><time datetime="${time}">3天</time></a></span>
  <div role="button"><svg aria-label="更多"><title>更多</title></svg></div></div>
  ${body}<div><div role="button"><svg aria-label="讚"></svg><span dir="auto">1.8K</span></div></div></div>`;
const threadsText = (text, counter = '') => `<span dir="auto"><span class="words">${text}</span>${counter}</span>`;
const threadsCounter = (position, total) => `<div><span>${position}</span><span>/</span><span>${total}</span></div>`;
const threadsUrl = (handle, code) => `https://www.threads.com/@${handle}/post/${code}`;
const map = threadsPicture('map');

const threadsPages = {
  thread: {
    url: threadsUrl('moss.trail', 'MossAAA1'),
    html: page([
      threadsPost('moss.trail', 'MossAAA1', '2026-12-19T10:00:00.000Z', `${threadsText('苔蘚步道第一天<span class="rest"></span>', threadsCounter(1, 2))}
        <div role="button" onclick="window.pressed=true;this.remove()">顯示更多</div>${map.html}
        <div><div role="button"><svg title="音訊已靜音"></svg></div><span dir="auto">示意歌曲 · 示意樂團</span></div>`),
      threadsPost('moss.trail', 'MossBBB2', '2026-12-19T10:05:00.000Z', `${threadsText('第二天下雨', threadsCounter(2, 2))}
        <div><video poster="https://cdn.example.com/v/rain.jpg" style="width:300px;height:180px"></video></div>
        ${threadsPost('cloud.diary', 'CloudQQ1', '2026-12-18T08:00:00.000Z', threadsText('山上的雲圖'))}`),
      threadsPost('slow.walker', 'WalkCCC3', '2026-12-19T12:00:00.000Z', threadsText('好美')),
      threadsPost('moss.trail', 'MossDDD4', '2026-12-19T13:00:00.000Z', threadsText('謝謝你')),
    ].join(''), "window.finishExpanding=()=>{document.querySelector('.rest').textContent='，一路都是霧。'}"),
    expected: {
      id: 'threads:MossAAA1', sourceUrl: threadsUrl('moss.trail', 'MossAAA1'), publisher: { id: 'moss.trail', name: 'moss.trail' }, publishedAt: '2026-12-19T10:00:00.000Z',
      contentExtent: 'full',
      bodyMarkdown: [
        '苔蘚步道第一天，一路都是霧。', `[圖片](${map.large})`, '第二天下雨', `[影片](${threadsUrl('moss.trail', 'MossBBB2')})`,
        `> cloud.diary · [原貼文](${threadsUrl('cloud.diary', 'CloudQQ1')})\n>\n> 山上的雲圖`,
      ].join('\n\n'),
    },
  },
  plain: {
    url: threadsUrl('cloud.diary', 'CloudEE5'),
    html: page(threadsPost('cloud.diary', 'CloudEE5', '2026-12-25T07:30:00.000Z',
      threadsText(`今天的筆記 <a href="https://l.threads.com/?u=${encodeURIComponent('https://example.com/notes/today')}&e=AT">example.com/notes/…</a>`))
      + threadsPost('slow.walker', 'WalkFFF6', '2026-12-25T08:00:00.000Z', threadsText('讀完了'))),
    expected: {
      id: 'threads:CloudEE5', publisher: { id: 'cloud.diary', name: 'cloud.diary' }, publishedAt: '2026-12-25T07:30:00.000Z',
      contentExtent: 'full', bodyMarkdown: '今天的筆記 <https://example.com/notes/today>',
    },
  },
  feed: { url: 'https://www.threads.com/', html: page(threadsPost('moss.trail', 'MossAAA1', '2026-12-19T10:00:00.000Z', threadsText('苔蘚步道第一天'))) },
};

export const socialPages = { x: xPages, threads: threadsPages };

/** Answers every request `context` makes to the sites with the made-up pages, and stops all else it asks of them. */
export async function serveSocialPages(context) {
  const html = new Map([...Object.values(xPages), ...Object.values(threadsPages)].map((entry) => [entry.url, entry.html]));
  await context.route((url) => url.protocol === 'https:', (route) => {
    const body = route.request().resourceType() === 'document' ? html.get(route.request().url()) : undefined;
    return body ? route.fulfill({ contentType: 'text/html; charset=utf-8', body }) : route.abort();
  });
}
