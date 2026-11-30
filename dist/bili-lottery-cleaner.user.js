// ==UserScript==
// @name         B站抽奖动态清理器
// @namespace    https://github.com/Yuchieh824/bili-lottery-cleaner
// @version      1.6.1
// @description  扫描当前账号转发过的官方互动抽奖动态，标注开奖时间，按状态筛选后批量删除
// @author       Yuchieh824
// @license      GPL-3.0
// @match        https://space.bilibili.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      api.bilibili.com
// @connect      api.vc.bilibili.com
// @connect      *.bilibili.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ============================================================
   * 常量
   * ============================================================ */

  const API_NAV = 'https://api.bilibili.com/x/web-interface/nav';
  const API_SPACE = 'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space';
  const API_DETAIL = 'https://api.bilibili.com/x/polymer/web-dynamic/v1/detail';
  // api.bilibili.com/x/dynamic/feed/del 已下线（返回 404 HTML），
  // 现在网页端走的是这个老 VC 接口
  const API_DEL = 'https://api.vc.bilibili.com/dynamic_svr/v1/dynamic_svr/rm_dynamic';
  const API_LOTTERY = 'https://api.vc.bilibili.com/lottery_svr/v1/lottery_svr/lottery_notice';

  // 列表分批渲染条数
  const RENDER_CHUNK = 60;

  /**
   * itemOpusStyle 必须保留：只有这种返回形式下，正文才会以
   * major.opus.summary.rich_text_nodes 给出，而官方互动抽奖的标识
   * （RICH_TEXT_NODE_TYPE_LOTTERY）就藏在这些节点里。
   * 去掉它虽然 major.type 会变回 MAJOR_TYPE_DRAW，但拿不到正文和抽奖标识。
   */
  const FEATURES = 'itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote,ugcDelete';

  /**
   * 可调参数。默认值刻意放慢：B 站对连续翻页很敏感，
   * 快一点就返回空列表或 -352，反而更慢。
   */
  const DEFAULTS = {
    scanDelay: 1000,   // 每页之间的基础间隔（毫秒）
    delDelay: 1200,    // 每条删除之间的基础间隔（毫秒）
    maxPages: 200,     // 翻页上限
    backoff: true      // 命中风控时自动放慢
  };

  const SETTINGS_KEY = 'lc_settings_v1';

  function loadSettings() {
    const merged = Object.assign({}, DEFAULTS);
    try {
      let raw = '';
      if (typeof GM_getValue === 'function') {
        raw = GM_getValue(SETTINGS_KEY, '');
      } else {
        raw = localStorage.getItem(SETTINGS_KEY) || '';
      }
      if (raw) Object.assign(merged, JSON.parse(raw));
    } catch (err) {
      // 读不出来就用默认值，不阻塞使用
    }
    return merged;
  }

  function saveSettings(next) {
    settings = Object.assign({}, DEFAULTS, next);
    try {
      const raw = JSON.stringify(settings);
      if (typeof GM_setValue === 'function') GM_setValue(SETTINGS_KEY, raw);
      else localStorage.setItem(SETTINGS_KEY, raw);
    } catch (err) {
      // 存储不可用（无痕模式等），本次会话内仍然生效
    }
  }

  let settings = loadSettings();

  /** 在基础间隔上加 ±20% 抖动，避免固定节奏 */
  function jitterDelay(base) {
    const ms = Number(base) || 1000;
    return Math.round(ms * (0.8 + Math.random() * 0.4));
  }

  /* ============================================================
   * #region md5
   * 用于 B 站 wbi 签名。浏览器 WebCrypto 不提供 MD5，自带一份实现。
   * ============================================================ */

  function md5(str) {
    const bytes = new TextEncoder().encode(String(str));
    const msgLen = bytes.length;
    const bitLen = msgLen * 8;

    // 补位：0x80 + 若干 0x00，最后 8 字节写小端长度
    const totalLen = (((msgLen + 8) >> 6) + 1) << 6;
    const buf = new Uint8Array(totalLen);
    buf.set(bytes);
    buf[msgLen] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(totalLen - 8, bitLen >>> 0, true);
    view.setUint32(totalLen - 4, Math.floor(bitLen / 4294967296), true);

    const S = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
    ];
    const K = new Uint32Array(64);
    for (let i = 0; i < 64; i++) {
      K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
    }

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;

    const M = new Uint32Array(16);
    for (let off = 0; off < totalLen; off += 64) {
      for (let i = 0; i < 16; i++) {
        M[i] = view.getUint32(off + i * 4, true);
      }
      let A = a0;
      let B = b0;
      let C = c0;
      let D = d0;

      for (let i = 0; i < 64; i++) {
        let F;
        let g;
        if (i < 16) {
          F = (B & C) | (~B & D);
          g = i;
        } else if (i < 32) {
          F = (D & B) | (~D & C);
          g = (5 * i + 1) % 16;
        } else if (i < 48) {
          F = B ^ C ^ D;
          g = (3 * i + 5) % 16;
        } else {
          F = C ^ (B | ~D);
          g = (7 * i) % 16;
        }
        F = (F + A + K[i] + M[g]) >>> 0;
        A = D;
        D = C;
        C = B;
        B = (B + ((F << S[i]) | (F >>> (32 - S[i])))) >>> 0;
      }

      a0 = (a0 + A) >>> 0;
      b0 = (b0 + B) >>> 0;
      c0 = (c0 + C) >>> 0;
      d0 = (d0 + D) >>> 0;
    }

    const out = new Uint8Array(16);
    const ov = new DataView(out.buffer);
    ov.setUint32(0, a0, true);
    ov.setUint32(4, b0, true);
    ov.setUint32(8, c0, true);
    ov.setUint32(12, d0, true);

    let hex = '';
    for (let i = 0; i < 16; i++) {
      hex += out[i].toString(16).padStart(2, '0');
    }
    return hex;
  }

  /* ============================================================
   * #region wbi
   * B 站 web 接口签名：mixinKey = 打乱表重排(imgKey + subKey) 取前 32 位
   * ============================================================ */

  const MIXIN_KEY_ENC_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
    27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
    37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
    22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
  ];

  function getMixinKey(orig) {
    let mixin = '';
    for (let i = 0; i < MIXIN_KEY_ENC_TAB.length; i++) {
      mixin += orig[MIXIN_KEY_ENC_TAB[i]];
    }
    return mixin.slice(0, 32);
  }

  function encWbi(params, imgKey, subKey) {
    const mixinKey = getMixinKey(imgKey + subKey);
    const wts = Math.round(Date.now() / 1000);
    const merged = Object.assign({}, params, { wts: wts });

    const query = Object.keys(merged)
      .filter(function (k) {
        return merged[k] !== undefined && merged[k] !== null;
      })
      .sort()
      .map(function (k) {
        const v = String(merged[k]).replace(/[!'()*]/g, '');
        return encodeURIComponent(k) + '=' + encodeURIComponent(v);
      })
      .join('&');

    return query + '&w_rid=' + md5(query + mixinKey);
  }

  /* ============================================================
   * 基础工具
   * ============================================================ */

  function sleep(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms);
    });
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function fmtTime(ts) {
    if (!ts) return '未知';
    const d = new Date(ts * 1000);
    return (
      d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    );
  }

  function fmtRelative(ts) {
    const diff = Date.now() - ts * 1000;
    const abs = Math.abs(diff);
    const suffix = diff > 0 ? '前' : '后';
    if (abs < 60 * 1000) return '刚刚';
    if (abs < 3600 * 1000) return Math.round(abs / 60000) + ' 分钟' + suffix;
    if (abs < 86400 * 1000) return Math.round(abs / 3600000) + ' 小时' + suffix;
    return Math.round(abs / 86400000) + ' 天' + suffix;
  }

  function getCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  /**
   * 轻量 DOM 构造器，避免用 innerHTML 拼接用户内容（防注入）。
   */
  function h(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        const val = attrs[key];
        if (val === null || val === undefined || val === false) return;
        if (key === 'class') node.className = val;
        else if (key === 'text') node.textContent = val;
        else if (key === 'style') node.style.cssText = val;
        else if (key.slice(0, 2) === 'on') node.addEventListener(key.slice(2).toLowerCase(), val);
        else node.setAttribute(key, val);
      });
    }
    if (children) {
      (Array.isArray(children) ? children : [children]).forEach(function (child) {
        if (child === null || child === undefined || child === false) return;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
      });
    }
    return node;
  }

  /**
   * SVG 必须用 createElementNS 创建，document.createElement('svg') 只会得到一个
   * 未识别的 HTML 元素，图标不会渲染。
   */
  function svgIcon(pathD, size) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 14));
    svg.setAttribute('height', String(size || 14));
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', pathD);
    svg.appendChild(path);
    return svg;
  }

  /* ============================================================
   * 请求封装
   * ============================================================ */

  function gmRequest(opts) {
    return new Promise(function (resolve, reject) {
      GM_xmlhttpRequest({
        method: opts.method || 'GET',
        url: opts.url,
        data: opts.data,
        headers: Object.assign(
          { Accept: 'application/json, text/plain, */*' },
          opts.headers || {}
        ),
        timeout: opts.timeout || 20000,
        onload: function (res) {
          let body;
          try {
            body = JSON.parse(res.responseText);
          } catch (err) {
            reject(new Error('接口返回非 JSON（HTTP ' + res.status + '）：' + String(res.responseText).slice(0, 160)));
            return;
          }
          resolve(body);
        },
        onerror: function () {
          reject(new Error('网络请求失败，请检查网络后重试'));
        },
        ontimeout: function () {
          reject(new Error('请求超时，B 站接口响应过慢'));
        },
        onabort: function () {
          reject(new Error('请求已取消'));
        }
      });
    });
  }

  /**
   * 降级通道：B 站接口对 space.bilibili.com 放开了 CORS 且允许带 cookie，
   * 所以没有 GM_xmlhttpRequest 时（例如直接粘到控制台调试）用 fetch 一样能跑。
   */
  function fetchRequest(opts) {
    return fetch(opts.url, {
      method: opts.method || 'GET',
      credentials: 'include',
      headers: opts.headers || {},
      body: opts.data
    }).then(function (res) {
      return res.text().then(function (text) {
        try {
          return JSON.parse(text);
        } catch (err) {
          throw new Error('接口返回非 JSON（HTTP ' + res.status + '）：' + text.slice(0, 160));
        }
      });
    }, function () {
      throw new Error('网络请求失败，请检查网络后重试');
    });
  }

  function request(opts) {
    return typeof GM_xmlhttpRequest === 'function' ? gmRequest(opts) : fetchRequest(opts);
  }

  /**
   * 把 B 站常见错误码翻译成人话。
   */
  function describeCode(code, message) {
    const map = {
      '-101': '未登录，请先在当前浏览器登录 B 站',
      '-111': 'CSRF 校验失败（cookie 里的 bili_jct 无效），请刷新页面或重新登录',
      '-352': '触发风控，请降低操作频率，稍后重试',
      '-400': '请求参数有误',
      '-404': '内容不存在或已被删除',
      '4100000': '未登录，请先登录 B 站',
      '-412': '触发风控，请降低操作频率'
    };
    const known = map[String(code)];
    if (known) return known + '（code ' + code + '）';
    return (message || '未知错误') + '（code ' + code + '）';
  }

  /* ============================================================
   * B 站接口
   * ============================================================ */

  async function fetchNav() {
    const res = await request({ url: API_NAV });
    if (!res || res.code !== 0) {
      throw new Error(describeCode(res && res.code, res && res.message));
    }
    const data = res.data || {};
    const wbi = data.wbi_img || {};
    const pickKey = function (url) {
      if (!url) return '';
      const file = url.slice(url.lastIndexOf('/') + 1);
      return file.split('.')[0];
    };
    return {
      isLogin: !!data.isLogin,
      mid: data.mid || 0,
      uname: data.uname || '',
      imgKey: pickKey(wbi.img_url),
      subKey: pickKey(wbi.sub_url)
    };
  }

  async function fetchSpacePage(mid, offset, keys) {
    const params = {
      host_mid: mid,
      timezone_offset: -480,
      platform: 'web',
      features: FEATURES,
      web_location: '333.999'
    };
    if (offset) params.offset = offset;
    const query = encWbi(params, keys.imgKey, keys.subKey);
    const res = await request({ url: API_SPACE + '?' + query });
    if (!res || res.code !== 0) {
      const err = new Error(describeCode(res && res.code, res && res.message));
      err.code = res && res.code;
      throw err;
    }
    return res.data || {};
  }

  /** 抽奖开奖信息：business_id 要用「原动态」id，不是转发动态的 id */
  async function fetchLotteryNotice(origId) {
    const url = API_LOTTERY + '?business_id=' + encodeURIComponent(origId) +
      '&business_type=1&web_location=333.1330';
    const res = await request({ url: url });
    if (!res || res.code !== 0) return null;
    return res.data || null;
  }

  /**
   * 补齐单条记录：
   *   1. 开奖时间走 lottery_notice —— 动态列表接口的 draw 里根本没有这个字段，
   *      只有抽奖服务才知道 lottery_time / participants
   *   2. 正文为空时再走 detail 接口重新解析
   */
  async function enrichRecord(rec) {
    let changed = false;

    if (rec.origId) {
      try {
        const info = await fetchLotteryNotice(rec.origId);
        if (info && info.lottery_time) {
          rec.lotteryTime = Number(info.lottery_time);
          if (info.participants !== undefined && info.participants !== null) {
            rec.participants = info.participants;
          }
          const now = Date.now() / 1000;
          rec.status = rec.lotteryTime <= now ? 'drawn' : 'pending';
          rec.checked = rec.status !== 'pending';
          changed = true;
        }
      } catch (err) {
        // 查不到就保持「未知」，不影响其它字段
      }
    }

    if (!rec.origText) {
      try {
        const res = await request({ url: API_DETAIL + '?id=' + encodeURIComponent(rec.id) });
        if (res && res.code === 0) {
          const item = res.data && res.data.item;
          if (item && item.orig) {
            const fresh = buildRecord(item);
            if (fresh) {
              rec.origText = fresh.origText || rec.origText;
              rec.origAuthor = fresh.origAuthor || rec.origAuthor;
              rec.cover = fresh.cover || rec.cover;
              if (fresh.origId) rec.origId = fresh.origId;
              changed = true;
            }
          }
        }
      } catch (err) {
        // 单条失败不影响整体
      }
    }

    return changed;
  }

  /** 还没拿到开奖时间、且原动态还在的条目 */
  function pendingQueries() {
    return state.items.filter(function (r) {
      return !r.origGone && r.origId && !r.lotteryTime;
    });
  }

  /**
   * 单独查询开奖状态。
   * 和扫描分开是有意的：有时抽奖只集中在动态前几条，扫完就能直接查，
   * 不用等把几千条动态翻完。
   */
  async function queryAll() {
    if (state.querying || state.scanning || state.deleting) return;

    const queue = pendingQueries();
    if (!queue.length) {
      setStatus('没有需要查询开奖时间的条目', 'info');
      return;
    }

    state.querying = true;
    state.stopQuery = false;
    updateQueryBtn();
    renderList();

    let hit = 0;
    for (let i = 0; i < queue.length; i++) {
      if (state.stopQuery) break;
      const changed = await enrichRecord(queue[i]);
      if (changed) hit += 1;
      setStatus('正在查询开奖状态 ' + (i + 1) + ' / ' + queue.length + '，已查到 ' + hit + ' 条', 'info');
      if (i % 3 === 0) scheduleRender();
      if (i < queue.length - 1 && !state.stopQuery) {
        await sleep(jitterDelay(settings.scanDelay));
      }
    }

    state.querying = false;
    updateQueryBtn();
    renderList();
    setStatus(
      (state.stopQuery ? '已停止查询' : '查询完成') + '：共 ' + queue.length +
      ' 条，查到开奖信息 ' + hit + ' 条',
      state.stopQuery ? 'warn' : 'ok'
    );
  }

  function updateQueryBtn() {
    if (!ui.queryBtn) return;
    if (state.querying) {
      ui.queryBtn.className = 'lc-btn lc-btn--danger';
      ui.queryBtn.textContent = '停止查询';
      ui.queryBtn.disabled = false;
      return;
    }
    const pending = pendingQueries().length;
    const canQuery = state.scannedOnce && pending > 0;
    ui.queryBtn.className = 'lc-btn' + (canQuery ? ' lc-btn--on' : '');
    ui.queryBtn.textContent = '开始查询';
    // 扫描完成（含手动停止）之后才允许查
    ui.queryBtn.disabled = !canQuery;
  }

  function onQueryBtnClick() {
    if (state.querying) {
      state.stopQuery = true;
      setStatus('正在停止查询，等当前这条返回…', 'warn');
      return;
    }
    queryAll();
  }

  async function deleteDynamic(dynamicId, csrf) {
    const qs = 'dynamic_id=' + encodeURIComponent(dynamicId) + '&csrf=' + encodeURIComponent(csrf);
    let res = await request({ url: API_DEL + '?' + qs, method: 'POST' });
    // 只有在「参数有误」时才换 form body 重试；风控(-352)或鉴权失败重试只会更糟
    if (res && res.code === -400) {
      const retry = await request({
        url: API_DEL,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: qs
      });
      if (retry && retry.code === 0) return retry;
    }
    return res;
  }

  /* ============================================================
   * 抽奖识别
   * ============================================================ */

  /**
   * 官方互动抽奖的标识：正文富文本里的一个 LOTTERY 节点。
   * 页面上渲染成带 SVG 图标的「互动抽奖」蓝色标签，
   * 节点里的 rid 是抽奖 ID，正文就是 opus.summary.text。
   */
  function findLotteryNode(item) {
    if (!item || !item.modules) return null;
    const md = item.modules.module_dynamic || {};
    const opus = md.major && md.major.opus;
    const summary = opus && opus.summary;
    const nodes = (summary && summary.rich_text_nodes) || [];
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].type === 'RICH_TEXT_NODE_TYPE_LOTTERY') return nodes[i];
    }
    return null;
  }

  /**
   * 判断一条动态是否是官方抽奖。三个信号：
   *   1. 正文里有 RICH_TEXT_NODE_TYPE_LOTTERY 节点 —— 当前 B 站的主力形式
   *   2. major.type === MAJOR_TYPE_DRAW —— 旧版抽奖卡片
   *   3. additional.type === ADDITIONAL_TYPE_UPOWER_LOTTERY —— 充电专属抽奖
   */
  function isLotteryDynamic(item) {
    if (!item || !item.modules) return false;
    if (findLotteryNode(item)) return true;
    const md = item.modules.module_dynamic || {};
    const major = md.major || {};
    if (major.type === 'MAJOR_TYPE_DRAW') return true;
    const additional = md.additional || {};
    if (additional.type === 'ADDITIONAL_TYPE_UPOWER_LOTTERY') return true;
    return false;
  }

  /**
   * 在转发链上找抽奖原动态。B 站一般只允许转发原动态，
   * 这里最多向下找两层，兼容历史数据里的连环转发。
   */
  function resolveLotteryTarget(item, depth) {
    const level = depth || 0;
    if (!item || level > 2) return null;
    if (isLotteryDynamic(item)) return item;
    if (item.type === 'DYNAMIC_TYPE_FORWARD' && item.orig) {
      return resolveLotteryTarget(item.orig, level + 1);
    }
    return null;
  }

  function buildRecord(item) {
    if (!item || item.type !== 'DYNAMIC_TYPE_FORWARD') return null;

    const selfMd = (item.modules && item.modules.module_dynamic) || {};
    const id = String(item.id_str || item.id || '');

    const rec = {
      id: id,
      url: 'https://t.bilibili.com/' + id,
      forwardTime: (item.modules && item.modules.module_author && item.modules.module_author.pub_ts) || 0,
      forwardText: (selfMd.desc && selfMd.desc.text) || '',
      origText: '',
      origAuthor: '',
      cover: '',
      lotteryTime: 0,
      participants: null,
      origId: '',
      status: 'unknown',
      origGone: false,
      checked: true,
      deleted: false,
      failed: false,
      error: ''
    };

    // 原动态已被删除：它仍然是「转发」，一并列出交给用户决定，
    // 只是拿不到抽奖字段，无法判断是否开奖，单独标记。
    if (!item.orig) {
      rec.origGone = true;
      state.invisibleForwards += 1;
      return rec;
    }

    const target = resolveLotteryTarget(item.orig);
    if (!target) return null;

    const md = (target.modules && target.modules.module_dynamic) || {};

    rec.origText =
      (md.desc && md.desc.text) ||
      (md.major && md.major.opus && md.major.opus.summary && md.major.opus.summary.text) ||
      (md.major && md.major.draw && md.major.draw.text_1) ||
      '';
    rec.origAuthor = (target.modules && target.modules.module_author && target.modules.module_author.name) || '';
    // 查开奖状态要用「原动态」的 id，不是转发动态的 id
    rec.origId = String(target.id_str || target.id || '');

    const pics =
      (md.major && md.major.opus && md.major.opus.pics) ||
      (selfMd.major && selfMd.major.opus && selfMd.major.opus.pics) ||
      [];
    rec.cover = pics.length && pics[0] ? (pics[0].url || '') : '';

    const draw = (md.major && md.major.draw) || {};
    const upower = (md.additional && md.additional.upower_lottery) || {};

    rec.lotteryTime = Number(draw.lottery_time || upower.lottery_time || draw.show_time || 0);
    rec.participants =
      draw.participants !== undefined ? draw.participants :
        (upower.participants !== undefined ? upower.participants : null);

    const now = Date.now() / 1000;
    if (!rec.lotteryTime) rec.status = 'unknown';
    else if (rec.lotteryTime <= now) rec.status = 'drawn';
    else rec.status = 'pending';

    // 未开奖默认不勾：删掉万一中奖就领不到了
    rec.checked = rec.status !== 'pending';

    return rec;
  }

  /* ============================================================
   * 状态
   * ============================================================ */

  const state = {
    mid: 0,
    uname: '',
    scanning: false,
    stopScan: false,
    scannedPages: 0,
    scannedCount: 0,
    invisibleForwards: 0,
    items: [],
    seen: new Set(),
    filter: 'all',
    keyword: '',
    deleting: false,
    stopDelete: false,
    querying: false,
    stopQuery: false,
    scannedOnce: false
  };

  /* ============================================================
   * 样式
   * ============================================================ */

  const CSS = `
:host { all: initial; }
.lc-root, .lc-root * { box-sizing: border-box; }
.lc-root {
  position: fixed; inset: 0; pointer-events: none; z-index: 2147483000;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
  font-size: 13px; line-height: 1.55; color: #e8e8ec; text-align: left;
  -webkit-font-smoothing: antialiased;
}
.lc-fab {
  position: absolute; right: 22px; bottom: 118px; pointer-events: auto;
  display: inline-flex; align-items: center; gap: 7px;
  padding: 9px 15px; border: 0; border-radius: 999px;
  background: linear-gradient(135deg, #fb7299, #fc9bb3);
  color: #fff; font-size: 13px; font-weight: 600; font-family: inherit;
  cursor: pointer; box-shadow: 0 6px 20px rgba(251,114,153,.35);
  transition: transform .15s ease, box-shadow .15s ease;
}
.lc-fab:hover { transform: translateY(-2px); box-shadow: 0 10px 26px rgba(251,114,153,.45); }
.lc-fab svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; }

.lc-overlay {
  position: absolute; inset: 0; pointer-events: auto;
  display: flex; align-items: center; justify-content: center;
  background: rgba(0,0,0,.58); backdrop-filter: blur(2px);
}
.lc-overlay[hidden] { display: none; }

.lc-panel {
  position: relative;
  width: min(960px, calc(100vw - 40px));
  height: min(780px, calc(100vh - 56px));
  display: flex; flex-direction: column;
  background: #17171b; border: 1px solid rgba(255,255,255,.1);
  border-radius: 14px; overflow: hidden;
  box-shadow: 0 24px 70px rgba(0,0,0,.65);
}
.lc-head {
  display: flex; align-items: center; gap: 10px;
  padding: 14px 18px 10px;
}
.lc-title { font-size: 15px; font-weight: 700; letter-spacing: .3px; }
.lc-spacer { flex: 1; }
.lc-icon-btn {
  width: 28px; height: 28px; border: 0; border-radius: 8px;
  background: rgba(255,255,255,.06); color: #b9b9c4;
  font-size: 16px; line-height: 1; cursor: pointer; font-family: inherit;
}
.lc-icon-btn:hover { background: rgba(255,255,255,.12); color: #fff; }

.lc-note {
  margin: 0 18px 10px; padding: 8px 11px;
  background: rgba(251,114,153,.08); border: 1px solid rgba(251,114,153,.22);
  border-radius: 8px; font-size: 12px; color: #f0a6bb; line-height: 1.6;
}
.lc-note b { color: #ffb3c7; font-weight: 600; }

.lc-tabs { display: flex; gap: 6px; padding: 0 18px 10px; flex-wrap: wrap; }
.lc-tab {
  padding: 5px 11px; border: 1px solid rgba(255,255,255,.1); border-radius: 999px;
  background: transparent; color: #a5a5b0; font-size: 12px; cursor: pointer;
  font-family: inherit; transition: all .12s ease;
}
.lc-tab:hover { border-color: rgba(251,114,153,.5); color: #e8e8ec; }
.lc-tab.is-on { background: rgba(251,114,153,.16); border-color: #fb7299; color: #ffb3c7; }
.lc-tab em { font-style: normal; opacity: .75; margin-left: 3px; }

.lc-tools { display: flex; gap: 8px; align-items: center; padding: 0 18px 10px; }
.lc-search {
  flex: 1; min-width: 120px; height: 30px; padding: 0 10px;
  background: #202027; border: 1px solid rgba(255,255,255,.1); border-radius: 8px;
  color: #e8e8ec; font-size: 12px; font-family: inherit; outline: none;
}
.lc-search:focus { border-color: rgba(251,114,153,.6); }
.lc-btn {
  height: 30px; padding: 0 12px; border-radius: 8px;
  border: 1px solid rgba(255,255,255,.12); background: rgba(255,255,255,.05);
  color: #d8d8e0; font-size: 12px; font-family: inherit; cursor: pointer;
  transition: all .12s ease; white-space: nowrap;
}
.lc-btn:hover { background: rgba(255,255,255,.11); color: #fff; }
.lc-btn:disabled { opacity: .4; cursor: not-allowed; }
.lc-btn--danger {
  background: linear-gradient(135deg, #e5484d, #f0676b); border-color: transparent;
  color: #fff; font-weight: 600;
}
.lc-btn--danger:hover { background: linear-gradient(135deg, #d13b40, #e5484d); color: #fff; }
/* 激活态沿用上方标签页的粉色，而不是绿色 */
.lc-btn--on {
  background: rgba(251,114,153,.16); border-color: #fb7299;
  color: #ffb3c7; font-weight: 600;
}
.lc-btn--on:hover { background: rgba(251,114,153,.24); color: #ffc6d6; }

.lc-status {
  padding: 0 18px 8px; font-size: 12px; color: #9a9aa6; min-height: 18px;
}
.lc-status--ok { color: #5fd08a; }
.lc-status--warn { color: #f5b955; }
.lc-status--error { color: #ff7b7b; }
.lc-status .lc-num {
  color: #ffb3c7; font-weight: 700; font-size: 13px;
  font-variant-numeric: tabular-nums;
}
.lc-status--ok .lc-num,
.lc-status--warn .lc-num,
.lc-status--error .lc-num { color: inherit; }
.lc-bar {
  height: 3px; margin: 0 18px 8px; border-radius: 2px;
  background: rgba(255,255,255,.08); overflow: hidden;
}
.lc-bar[hidden] { display: none; }
.lc-bar i {
  display: block; height: 100%; width: 0;
  background: linear-gradient(90deg, #fb7299, #ffb3c7);
  transition: width .25s ease;
}

.lc-list {
  flex: 1; overflow-y: auto; border-top: 1px solid rgba(255,255,255,.07);
  scrollbar-width: thin;
}
.lc-list::-webkit-scrollbar { width: 8px; }
.lc-list::-webkit-scrollbar-thumb { background: rgba(255,255,255,.14); border-radius: 4px; }

.lc-item {
  display: flex; gap: 11px; padding: 10px 18px;
  border-bottom: 1px solid rgba(255,255,255,.05);
  cursor: pointer; align-items: flex-start;
}
.lc-item:hover { background: rgba(255,255,255,.035); }
.lc-item input[type="checkbox"] {
  margin-top: 2px; width: 15px; height: 15px; accent-color: #fb7299;
  cursor: pointer; flex: 0 0 auto;
}
.lc-thumb {
  width: 60px; height: 60px; border-radius: 8px; overflow: hidden;
  background: #26262e; flex: 0 0 auto;
}
.lc-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.lc-main { flex: 1; min-width: 0; }
.lc-text {
  color: #dcdce4; font-size: 13px;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  overflow: hidden; word-break: break-all;
}
.lc-text em { font-style: normal; color: #7c7c88; }
.lc-meta {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  margin-top: 5px; font-size: 11.5px; color: #80808c;
}
.lc-tag {
  padding: 1px 7px; border-radius: 999px; font-size: 11px;
  border: 1px solid transparent; white-space: nowrap;
}
.lc-tag--drawn { background: rgba(45,181,93,.14); border-color: rgba(45,181,93,.4); color: #5fd08a; }
.lc-tag--pending { background: rgba(240,160,32,.14); border-color: rgba(240,160,32,.4); color: #f5b955; }
.lc-tag--unknown { background: rgba(255,255,255,.07); border-color: rgba(255,255,255,.16); color: #9a9aa6; }
.lc-tag--gone { background: rgba(255,120,120,.12); border-color: rgba(255,120,120,.34); color: #ff9b9b; }
.lc-link { color: #fb7299; text-decoration: none; }
.lc-link:hover { text-decoration: underline; }
.lc-item--done { opacity: .35; }
.lc-item--fail { background: rgba(229,72,77,.08); }

.lc-empty { padding: 44px 20px; text-align: center; color: #7c7c88; font-size: 13px; }

.lc-foot {
  display: flex; align-items: center; gap: 12px;
  padding: 12px 18px; border-top: 1px solid rgba(255,255,255,.09);
  background: #141419;
}
.lc-count { font-size: 12.5px; color: #a5a5b0; }
.lc-count b { color: #ffb3c7; font-size: 14px; }

.lc-confirm {
  position: absolute; inset: 0; z-index: 5;
  display: flex; align-items: center; justify-content: center;
  background: rgba(0,0,0,.74);
}
.lc-confirm[hidden] { display: none; }
.lc-confirm-box {
  width: min(400px, calc(100% - 48px));
  background: #1e1e24; border: 1px solid rgba(255,255,255,.12);
  border-radius: 12px; padding: 20px; box-shadow: 0 18px 48px rgba(0,0,0,.6);
}
.lc-confirm-box h3 { margin: 0 0 10px; font-size: 14px; color: #fff; }
.lc-confirm-box p { margin: 0 0 6px; font-size: 12.5px; color: #b0b0bc; line-height: 1.7; white-space: pre-line; }
.lc-confirm-warn { color: #ffb3c7; white-space: pre-line; }

.lc-settings {
  position: absolute; inset: 0; z-index: 6;
  display: flex; align-items: center; justify-content: center;
  background: rgba(0,0,0,.74);
}
.lc-settings[hidden] { display: none; }
.lc-settings-box {
  width: min(430px, calc(100% - 48px));
  background: #1e1e24; border: 1px solid rgba(255,255,255,.12);
  border-radius: 12px; padding: 20px; box-shadow: 0 18px 48px rgba(0,0,0,.6);
}
.lc-settings-box h3 { margin: 0 0 6px; font-size: 14px; color: #fff; }
.lc-hint { margin: 0 0 16px; font-size: 12px; color: #8b8b96; line-height: 1.65; white-space: pre-line; }
.lc-field {
  display: flex; align-items: center; gap: 10px;
  margin-bottom: 12px; font-size: 12.5px; color: #c8c8d2; cursor: pointer;
}
.lc-field > span:first-child { width: 76px; flex: 0 0 auto; }
.lc-field input[type="number"] {
  width: 92px; height: 30px; padding: 0 8px;
  background: #26262e; border: 1px solid rgba(255,255,255,.12); border-radius: 7px;
  color: #e8e8ec; font-size: 12.5px; font-family: inherit; outline: none;
}
.lc-field input[type="number"]:focus { border-color: rgba(251,114,153,.6); }
.lc-field em { font-style: normal; color: #7c7c88; font-size: 11.5px; }
.lc-field--check { gap: 8px; }
.lc-field--check span { width: auto; }
.lc-field--check input { width: 14px; height: 14px; accent-color: #fb7299; flex: 0 0 auto; }
.lc-settings-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
.lc-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
`;

  /* ============================================================
   * UI
   * ============================================================ */

  const ui = {};

  function buildUI() {
    // 重复注入（例如反复把脚本粘到控制台）时先清掉旧实例，避免出现两个按钮
    const stale = document.getElementById('bili-lottery-cleaner-root');
    if (stale) stale.remove();

    const host = document.createElement('div');
    host.id = 'bili-lottery-cleaner-root';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.appendChild(h('style', { text: CSS }));

    const fab = h('button', {
      class: 'lc-fab',
      title: '扫描并清理转发的抽奖动态',
      onclick: openPanel
    }, [
      svgIcon('M20 12v9H4v-9M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z'),
      h('span', { text: '抽奖清理' })
    ]);

    const statusText = h('div', { class: 'lc-status' }, [h('span', { text: '点击右上角开始扫描' })]);

    const barFill = h('i');
    const bar = h('div', { class: 'lc-bar', hidden: 'hidden' }, [barFill]);

    const tabs = h('div', { class: 'lc-tabs' });
    const search = h('input', {
      class: 'lc-search',
      placeholder: '搜索原动态文字 / UP 主',
      oninput: function (e) {
        state.keyword = e.target.value;
        ui.listEl.scrollTop = 0;
        renderList();
      }
    });
    const selectAllBtn = h('button', { class: 'lc-btn', text: '全选', onclick: onSelectAllClick });
    const scanBtn = h('button', { class: 'lc-btn lc-btn--on', text: '开始扫描', onclick: onScanBtn });
    const queryBtn = h('button', {
      class: 'lc-btn', text: '开始查询', disabled: 'disabled', onclick: onQueryBtnClick
    });
    const tools = h('div', { class: 'lc-tools' }, [search, selectAllBtn, scanBtn, queryBtn]);

    const listEl = h('div', { class: 'lc-list' });
    const sentinel = h('div', { style: 'height:1px;' });
    listEl.appendChild(sentinel);

    const countEl = h('div', { class: 'lc-count' });
    const delBtn = h('button', {
      class: 'lc-btn lc-btn--danger',
      text: '删除选中',
      disabled: 'disabled',
      onclick: onDelBtnClick
    });

    const foot = h('div', { class: 'lc-foot' }, [countEl, h('div', { class: 'lc-spacer' }), delBtn]);

    const confirmTitle = h('h3', { text: '确认删除？' });
    const confirmBody = h('p');
    const confirmWarn = h('p', { class: 'lc-confirm-warn' });
    const confirmOk = h('button', { class: 'lc-btn lc-btn--danger', text: '确认删除', onclick: runDelete });
    const confirmCancel = h('button', { class: 'lc-btn', text: '取消', onclick: closeConfirm });

    const confirmBox = h('div', { class: 'lc-confirm-box' }, [
      confirmTitle,
      confirmBody,
      confirmWarn,
      h('div', { class: 'lc-confirm-actions' }, [confirmCancel, confirmOk])
    ]);
    const confirmLayer = h('div', { class: 'lc-confirm', hidden: 'hidden' }, [confirmBox]);

    // ---- 设置层：所有可变参数都放这里，避免写死在代码里 ----
    const setScan = h('input', { type: 'number', min: '300', max: '30000', step: '100' });
    const setDel = h('input', { type: 'number', min: '300', max: '30000', step: '100' });
    const setPages = h('input', { type: 'number', min: '10', max: '5000', step: '10' });
    const setBackoff = h('input', { type: 'checkbox' });

    const settingsLayer = h('div', { class: 'lc-settings', hidden: 'hidden' }, [
      h('div', { class: 'lc-settings-box' }, [
        h('h3', { text: '扫描设置' }),
        h('p', {
          class: 'lc-hint',
          text: '间隔越小越快，也越容易触发 B 站风控。\n默认 1000 / 1200 毫秒。'
        }),
        h('label', { class: 'lc-field' }, [h('span', { text: '扫描间隔' }), setScan, h('em', { text: '毫秒 / 页' })]),
        h('label', { class: 'lc-field' }, [h('span', { text: '删除间隔' }), setDel, h('em', { text: '毫秒 / 条' })]),
        h('label', { class: 'lc-field' }, [h('span', { text: '最多页数' }), setPages, h('em', { text: '每页约 12 条' })]),
        h('label', { class: 'lc-field lc-field--check' }, [
          setBackoff,
          h('span', { text: '触发风控时自动放慢并重试（最多 3 次）' })
        ]),
        h('div', { class: 'lc-settings-actions' }, [
          h('button', { class: 'lc-btn', text: '恢复默认', onclick: resetSettings }),
          h('button', { class: 'lc-btn', text: '取消', onclick: closeSettings }),
          h('button', { class: 'lc-btn lc-btn--danger', text: '保存', onclick: applySettings })
        ])
      ])
    ]);

    const panel = h('div', { class: 'lc-panel' }, [
      h('div', { class: 'lc-head' }, [
        h('div', { class: 'lc-title', text: 'B站抽奖动态清理器' }),
        h('div', { class: 'lc-spacer' }),
        h('button', { class: 'lc-btn', text: '设置', onclick: openSettings }),
        h('button', { class: 'lc-icon-btn', text: '×', title: '关闭', onclick: closePanel })
      ]),
      h('div', { class: 'lc-note' }, [
        h('span', { text: '识别依据：原动态正文内' }),
        h('b', { text: '互动抽奖标识' }),
        h('span', { text: '。开奖时间逐条向抽奖服务查询，请稍作等待。删除操作不可撤销，请先确认后再执行。' })
      ]),
      tabs,
      tools,
      statusText,
      bar,
      listEl,
      foot,
      confirmLayer,
      settingsLayer
    ]);

    const overlay = h('div', { class: 'lc-overlay', hidden: 'hidden' }, [panel]);
    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closePanel();
    });

    const root = h('div', { class: 'lc-root' }, [fab, overlay]);
    shadow.appendChild(root);
    document.body.appendChild(host);

    Object.assign(ui, {
      host: host,
      shadow: shadow,
      fab: fab,
      overlay: overlay,
      panel: panel,
      listEl: listEl,
      sentinel: sentinel,
      statusText: statusText,
      bar: bar,
      barFill: barFill,
      tabs: tabs,
      countEl: countEl,
      delBtn: delBtn,
      search: search,
      selectAllBtn: selectAllBtn,
      scanBtn: scanBtn,
      queryBtn: queryBtn,
      confirmLayer: confirmLayer,
      confirmBody: confirmBody,
      confirmWarn: confirmWarn,
      confirmOk: confirmOk,
      settingsLayer: settingsLayer,
      setScan: setScan,
      setDel: setDel,
      setPages: setPages,
      setBackoff: setBackoff
    });

    setupObserver();
    renderTabs();
    updateFooter();
    updateScanBtn();
    updateQueryBtn();

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || ui.overlay.hidden) return;
      if (ui.settingsLayer && !ui.settingsLayer.hidden) { closeSettings(); return; }
      if (!ui.confirmLayer.hidden) { closeConfirm(); return; }
      closePanel();
    });
  }

  function setupObserver() {
    const observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) appendChunk();
      });
    }, { root: ui.listEl, rootMargin: '240px' });
    observer.observe(ui.sentinel);
    ui.observer = observer;
  }

  /* ============================================================
   * 渲染
   * ============================================================ */

  const renderState = { queue: [], cursor: 0 };

  function statusLabel(rec) {
    if (rec.origGone) {
      return { cls: 'lc-tag--gone', text: '原动态已删除' };
    }
    if (rec.status === 'drawn') {
      return { cls: 'lc-tag--drawn', text: '已开奖 · ' + fmtTime(rec.lotteryTime) };
    }
    if (rec.status === 'pending') {
      return { cls: 'lc-tag--pending', text: '未开奖 · ' + fmtRelative(rec.lotteryTime) + '开奖' };
    }
    return { cls: 'lc-tag--unknown', text: '开奖时间未知' };
  }

  function createRow(rec) {
    const label = statusLabel(rec);

    const checkbox = h('input', {
      type: 'checkbox',
      onchange: function (e) {
        rec.checked = e.target.checked;
        updateFooter();
        updateSelectAllBtn();
      }
    });
    checkbox.checked = rec.checked;

    const metaChildren = [
      h('span', { class: 'lc-tag ' + label.cls, text: label.text })
    ];
    if (rec.participants !== null && rec.participants !== undefined) {
      metaChildren.push(h('span', { text: '参与 ' + rec.participants + ' 人' }));
    }
    if (rec.origAuthor) {
      metaChildren.push(h('span', { text: '@' + rec.origAuthor }));
    }
    if (rec.forwardTime) {
      metaChildren.push(h('span', { text: '转发于 ' + fmtTime(rec.forwardTime) }));
    }
    const link = h('a', { class: 'lc-link', href: rec.url, target: '_blank', rel: 'noreferrer', text: '打开动态' });
    link.addEventListener('click', function (e) { e.stopPropagation(); });
    metaChildren.push(link);

    const textLine = rec.origText
      ? h('div', { class: 'lc-text', text: rec.origText })
      : h('div', { class: 'lc-text' }, [h('em', { text: '（原动态无文字内容）' })]);

    const children = [checkbox];
    if (rec.cover) {
      const img = h('img', { src: rec.cover, referrerpolicy: 'no-referrer', loading: 'lazy' });
      img.addEventListener('error', function () { img.parentNode.style.display = 'none'; });
      children.push(h('div', { class: 'lc-thumb' }, [img]));
    }
    children.push(h('div', { class: 'lc-main' }, [
      textLine,
      h('div', { class: 'lc-meta' }, metaChildren)
    ]));

    const row = h('label', { class: 'lc-item', 'data-id': rec.id }, children);
    // label 包裹 input 时浏览器已自动联动勾选，这里不能再手动 toggle，否则等于勾两次
    row.addEventListener('mousedown', function (e) {
      if (e.target.tagName !== 'A') e.stopPropagation();
    });
    return row;
  }

  function getFiltered() {
    const kw = state.keyword.trim().toLowerCase();
    const rank = { drawn: 0, pending: 1, unknown: 2 };
    return state.items
      .filter(function (rec) {
        if (rec.deleted) return false;
        if (state.filter !== 'all' && rec.status !== state.filter) return false;
        if (kw) {
          const hay = (rec.origText + ' ' + rec.forwardText + ' ' + rec.origAuthor).toLowerCase();
          if (hay.indexOf(kw) === -1) return false;
        }
        return true;
      })
      .sort(function (a, b) {
        if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
        return b.forwardTime - a.forwardTime;
      });
  }

  function renderList() {
    // 扫描过程中会频繁重渲染，记住滚动位置和已展开条数，避免列表突然缩回顶部
    const keepTop = ui.listEl.scrollTop;
    const keepCount = Math.max(renderState.cursor, RENDER_CHUNK);

    renderState.queue = getFiltered();
    renderState.cursor = 0;
    ui.listEl.textContent = '';
    ui.listEl.appendChild(ui.sentinel);

    if (!renderState.queue.length) {
      const tip = state.scanning ? '正在扫描，命中结果会实时出现…'
        : (state.items.length ? '当前筛选条件下没有匹配项' : '还没有数据，点「开始扫描」开始');
      ui.listEl.appendChild(h('div', { class: 'lc-empty', text: tip }));
    } else {
      appendChunk(keepCount);
    }

    ui.listEl.scrollTop = keepTop;
    updateFooter();
    renderTabs();
    updateSelectAllBtn();
    updateQueryBtn();
  }

  function appendChunk(count) {
    if (renderState.cursor >= renderState.queue.length) return;
    const size = count || RENDER_CHUNK;
    const slice = renderState.queue.slice(renderState.cursor, renderState.cursor + size);
    const frag = document.createDocumentFragment();
    slice.forEach(function (rec) { frag.appendChild(createRow(rec)); });
    ui.listEl.insertBefore(frag, ui.sentinel);
    renderState.cursor += slice.length;
  }

  let renderTimer = null;
  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(function () {
      renderTimer = null;
      renderList();
    }, 400);
  }

  function renderTabs() {
    const counts = { all: 0, drawn: 0, pending: 0, unknown: 0 };
    state.items.forEach(function (rec) {
      if (rec.deleted) return;
      counts.all += 1;
      counts[rec.status] = (counts[rec.status] || 0) + 1;
    });

    const defs = [
      { key: 'all', label: '全部' },
      { key: 'drawn', label: '已开奖' },
      { key: 'pending', label: '未开奖' },
      { key: 'unknown', label: '未知' }
    ];

    ui.tabs.textContent = '';
    defs.forEach(function (def) {
      const btn = h('button', {
        class: 'lc-tab' + (state.filter === def.key ? ' is-on' : ''),
        onclick: function () {
          state.filter = def.key;
          renderList();
        }
      }, [
        h('span', { text: def.label }),
        h('em', { text: String(counts[def.key] || 0) })
      ]);
      ui.tabs.appendChild(btn);
    });
  }

  /**
   * 当前删除范围 = 当前筛选列表里被勾选的条目。
   * 筛选只是视图过滤，若按「全局勾选」去删，用户筛出 2 条却删掉 5 条，
   * 这种看不见的删除是事故，所以范围必须与所见一致。
   */
  function currentSelection() {
    return getFiltered().filter(function (rec) { return rec.checked && !rec.deleted; });
  }

  function updateFooter() {
    const visible = getFiltered();
    const selected = currentSelection();
    const total = state.items.filter(function (rec) { return !rec.deleted; }).length;

    ui.countEl.textContent = '';
    ui.countEl.appendChild(h('span', { text: '已选 ' }));
    ui.countEl.appendChild(h('b', { text: String(selected.length) }));
    ui.countEl.appendChild(h('span', {
      text: state.filter === 'all'
        ? ' 条 / 共 ' + total + ' 条'
        : ' 条（当前筛选 ' + visible.length + ' 条，共 ' + total + ' 条）'
    }));

    if (state.deleting) {
      ui.delBtn.disabled = false;
      ui.delBtn.textContent = '停止删除';
    } else {
      ui.delBtn.disabled = (selected.length === 0);
      ui.delBtn.textContent = '删除选中（' + selected.length + '）';
    }
  }

  /**
   * 状态条。数字单独抽出来加粗高亮，扫到第几页、成功几条一眼能看到。
   * tone: 'ok' | 'warn' | 'error'，不传就是普通灰。
   */
  function setStatus(message, tone) {
    ui.statusText.textContent = '';
    const span = h('span', { class: tone ? 'lc-status--' + tone : '' });
    String(message).split(/(\d+)/).forEach(function (part) {
      if (!part) return;
      if (/^\d+$/.test(part)) span.appendChild(h('b', { class: 'lc-num', text: part }));
      else span.appendChild(document.createTextNode(part));
    });
    ui.statusText.appendChild(span);
  }

  function setProgress(ratio) {
    if (ratio === null) {
      ui.bar.hidden = true;
      ui.barFill.style.width = '0%';
      return;
    }
    ui.bar.hidden = false;
    ui.barFill.style.width = Math.max(0, Math.min(1, ratio)) * 100 + '%';
  }

  function isAllVisibleChecked() {
    const visible = getFiltered();
    if (!visible.length) return false;
    return visible.every(function (rec) { return rec.checked; });
  }

  /**
   * 全选按钮的激活状态由「当前筛选列表是否勾满」推导，
   * 所以每个标签页天然有自己的状态：已开奖默认勾满→激活，
   * 未开奖默认不勾→未激活，互不影响。
   */
  function updateSelectAllBtn() {
    if (!ui.selectAllBtn) return;
    ui.selectAllBtn.className = 'lc-btn' + (isAllVisibleChecked() ? ' lc-btn--on' : '');
  }

  function onSelectAllClick() {
    setAllVisible(!isAllVisibleChecked());
  }

  function setAllVisible(checked) {
    getFiltered().forEach(function (rec) { rec.checked = checked; });
    renderList();
  }

  function updateScanBtn() {
    if (!ui.scanBtn) return;
    if (state.scanning) {
      ui.scanBtn.className = 'lc-btn lc-btn--danger';
      ui.scanBtn.textContent = '停止扫描';
    } else {
      ui.scanBtn.className = 'lc-btn lc-btn--on';
      ui.scanBtn.textContent = '开始扫描';
    }
  }

  function onScanBtn() {
    if (state.scanning) {
      state.stopScan = true;
      setStatus('正在停止扫描，等当前页返回…');
      return;
    }
    startScan();
  }

  /* ============================================================
   * 扫描
   * ============================================================ */

  async function startScan() {
    if (state.scanning || state.deleting) return;

    state.scanning = true;
    state.stopScan = false;
    state.scannedPages = 0;
    state.scannedCount = 0;
    state.invisibleForwards = 0;
    state.items = [];
    state.seen = new Set();
    state.filter = 'all';
    state.keyword = '';
    if (ui.search) ui.search.value = '';
    state.scannedOnce = false;

    updateScanBtn();
    renderList();
    setProgress(0);
    setStatus('正在获取账号信息…', 'info');

    try {
      let nav = await fetchNav();
      if (!nav.isLogin || !nav.mid) {
        throw new Error('未检测到登录状态，请先在当前浏览器登录 B 站再试');
      }
      state.mid = nav.mid;
      state.uname = nav.uname;

      let offset = '';
      let page = 0;
      let currentDelay = settings.scanDelay;
      let retries = 0;

      while (page < settings.maxPages) {
        if (state.stopScan) break;

        // 每 20 页刷新一次 wbi key，避免长时间扫描时 key 过期
        if (page > 0 && page % 20 === 0) {
          try { nav = await fetchNav(); } catch (err) { /* key 刷新失败沿用旧的，继续跑 */ }
        }

        let data = null;
        try {
          data = await fetchSpacePage(state.mid, offset, nav);
        } catch (err) {
          if (err.code === -352) data = { items: [], has_more: true };
          else throw err;
        }

        const items = data.items || [];
        // code 0 + 空列表 + 仍有下一页：B 站限流的典型表现
        const throttled = !items.length && data.has_more;

        if (throttled) {
          retries += 1;
          if (!settings.backoff) {
            throw new Error('接口返回空页，可能已触发风控。请调大扫描间隔，或开启「风控自动退避」');
          }
          if (retries > 3) {
            throw new Error('连续 3 次返回空页，判定为风控，已停止。请调大扫描间隔后再试');
          }
          currentDelay = Math.min(Math.round(currentDelay * 1.8), 20000);
          setStatus('疑似触发风控，已放慢到 ' + (currentDelay / 1000).toFixed(1) + ' 秒/页，重试 ' + retries + '/3', 'warn');
          await sleep(currentDelay);
          continue;
        }

        // 请求顺利，间隔逐步回落到设定值
        retries = 0;
        currentDelay = Math.max(settings.scanDelay, Math.round(currentDelay * 0.85));

        state.scannedPages += 1;
        state.scannedCount += items.length;

        items.forEach(function (item) {
          const rec = buildRecord(item);
          if (!rec) return;
          if (state.seen.has(rec.id)) return;
          state.seen.add(rec.id);
          state.items.push(rec);
        });

        setStatus(
          '正在扫描：第 ' + state.scannedPages + ' 页，已读取 ' + state.scannedCount +
          ' 条动态，命中抽奖转发 ' + state.items.length + ' 条' +
          (state.invisibleForwards ? '（含 ' + state.invisibleForwards + ' 条原动态已删除）' : '')
        );
        scheduleRender();

        if (!data.has_more || !items.length) break;

        offset = data.offset || (items[items.length - 1] && items[items.length - 1].id_str) || '';
        if (!offset) break;

        page += 1;
        await sleep(jitterDelay(currentDelay));
      }

      state.scannedOnce = true;
      const tail = state.stopScan ? '（已手动停止）' : '';
      setStatus(
        '扫描完成' + tail + '：共读取 ' + state.scannedCount + ' 条动态，命中抽奖转发 ' +
        state.items.length + ' 条' +
        (state.invisibleForwards ? '，其中 ' + state.invisibleForwards + ' 条原动态已删除' : '') +
        '。点击「开始查询」可获取开奖时间',
        'ok'
      );
    } catch (err) {
      setStatus('扫描失败：' + (err && err.message ? err.message : String(err)), 'error');
    } finally {
      state.scanning = false;
      setProgress(null);
      updateScanBtn();
      updateQueryBtn();
      renderList();
    }
  }

  /* ============================================================
   * 删除
   * ============================================================ */

  function onDelBtnClick() {
    if (state.deleting) {
      state.stopDelete = true;
      setStatus('正在停止删除，等当前这条返回…');
      return;
    }
    askConfirm();
  }

  function askConfirm() {
    const selected = currentSelection();
    if (!selected.length) return;

    const drawn = selected.filter(function (rec) { return rec.status === 'drawn'; }).length;
    const pending = selected.filter(function (rec) { return rec.status === 'pending'; }).length;
    const gone = selected.filter(function (rec) { return rec.origGone; }).length;
    const unknown = selected.length - drawn - pending;

    ui.confirmBody.textContent =
      '将删除 ' + selected.length + ' 条转发动态（已开奖 ' + drawn +
      ' 条，未开奖 ' + pending + ' 条，无法确认开奖 ' + unknown + ' 条）。' +
      (gone ? '\n其中原动态已删除 ' + gone + ' 条。' : '') +
      (state.filter === 'all' ? '' : '\n删除范围仅限当前筛选列表中被勾选的条目。');

    const unqueried = pendingQueries().length;
    const warnParts = [];
    if (unqueried) {
      warnParts.push('注意：还有 ' + unqueried + ' 条未查询开奖状态，建议先点击「开始查询」，否则可能在没开奖时就删掉。');
    }
    if (pending > 0) {
      warnParts.push('其中 ' + pending + ' 条尚未开奖，删除后若中奖将无法领取。');
    }
    warnParts.push('删除操作不可撤销，请确认后再继续。');
    ui.confirmWarn.textContent = warnParts.join('\n');

    ui.confirmLayer.hidden = false;
  }

  function closeConfirm() {
    ui.confirmLayer.hidden = true;
  }

  /* ============================================================
   * 设置
   * ============================================================ */

  function clampNum(value, min, max, fallback) {
    const n = Number(value);
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function openSettings() {
    if (!ui.settingsLayer) return;
    ui.setScan.value = String(settings.scanDelay);
    ui.setDel.value = String(settings.delDelay);
    ui.setPages.value = String(settings.maxPages);
    ui.setBackoff.checked = !!settings.backoff;
    ui.settingsLayer.hidden = false;
  }

  function closeSettings() {
    if (ui.settingsLayer) ui.settingsLayer.hidden = true;
  }

  function resetSettings() {
    ui.setScan.value = String(DEFAULTS.scanDelay);
    ui.setDel.value = String(DEFAULTS.delDelay);
    ui.setPages.value = String(DEFAULTS.maxPages);
    ui.setBackoff.checked = DEFAULTS.backoff;
  }

  function applySettings() {
    saveSettings({
      scanDelay: clampNum(ui.setScan.value, 300, 30000, DEFAULTS.scanDelay),
      delDelay: clampNum(ui.setDel.value, 300, 30000, DEFAULTS.delDelay),
      maxPages: clampNum(ui.setPages.value, 10, 5000, DEFAULTS.maxPages),
      backoff: !!ui.setBackoff.checked
    });
    closeSettings();
    setStatus(
      '设置已保存：扫描 ' + settings.scanDelay + ' ms/页，删除 ' + settings.delDelay +
      ' ms/条，最多 ' + settings.maxPages + ' 页。下次扫描生效。', 'ok'
    );
  }

  async function runDelete() {
    closeConfirm();
    if (state.deleting) return;

    const csrf = getCookie('bili_jct');
    if (!csrf) {
      setStatus('读取不到 bili_jct（CSRF token），请刷新页面或重新登录后重试', 'error');
      return;
    }

    const queue = currentSelection();
    if (!queue.length) return;

    state.deleting = true;
    state.stopDelete = false;
    updateFooter();

    let ok = 0;
    let fail = 0;

    for (let i = 0; i < queue.length; i++) {
      if (state.stopDelete) break;

      const rec = queue[i];
      setStatus('正在删除 ' + (i + 1) + '/' + queue.length + '：' + rec.id + '（成功 ' + ok + '，失败 ' + fail + '）');
      setProgress((i + 1) / queue.length);

      let res;
      try {
        res = await deleteDynamic(rec.id, csrf);
      } catch (err) {
        res = { code: -1, message: err && err.message ? err.message : '请求异常' };
      }

      const row = ui.listEl.querySelector('[data-id="' + rec.id + '"]');

      if (res && res.code === 0) {
        ok += 1;
        rec.deleted = true;
        rec.checked = false;
        if (row) {
          row.classList.add('lc-item--done');
          const box = row.querySelector('input[type="checkbox"]');
          if (box) box.disabled = true;
        }
      } else {
        fail += 1;
        rec.failed = true;
        rec.error = describeCode(res && res.code, res && res.message);
        if (row) {
          row.classList.add('lc-item--fail');
          const tag = row.querySelector('.lc-tag');
          if (tag) {
            tag.className = 'lc-tag lc-tag--unknown';
            tag.textContent = '删除失败：' + rec.error;
          }
        }
        // CSRF 或登录失效时继续跑没有意义，直接中断
        if (res && (res.code === -101 || res.code === -111 || res.code === 4100000)) {
          setStatus('删除中断：' + rec.error, 'error');
          break;
        }
      }

      updateFooter();
      if (i < queue.length - 1 && !state.stopDelete) {
        await sleep(jitterDelay(settings.delDelay));
      }
    }

    state.deleting = false;
    setProgress(null);
    renderTabs();
    updateFooter();

    if (!state.stopDelete) {
      setStatus('删除完成：成功 ' + ok + ' 条，失败 ' + fail + ' 条' + (fail ? '，失败的条目已标红保留' : '') +
        (ok ? '。刷新页面后动态列表才会同步' : ''), fail > 0 ? 'warn' : 'ok');
      if (ok) renderList();
    } else {
      setStatus('已手动停止：成功 ' + ok + ' 条，剩余 ' + (queue.length - ok - fail) + ' 条未处理', 'warn');
      renderList();
    }
  }

  /* ============================================================
   * 页面门禁
   * 只在个人空间的「动态」页启用：https://space.bilibili.com/<UID>/dynamic
   * ============================================================ */

  function isTargetPage() {
    // 本地预览页（tests/preview.html）用 file:// 打开，路径不可能匹配，给个显式开关
    if (typeof window !== 'undefined' && window.__LC_PREVIEW__) return true;
    return /^\/\d+\/dynamic(\/|$)/.test(location.pathname);
  }

  function syncVisibility() {
    if (!ui.host) return;
    const on = isTargetPage();
    ui.host.style.display = on ? '' : 'none';
    if (!on && ui.overlay && !ui.overlay.hidden) {
      ui.overlay.hidden = true;
    }
  }

  /* ============================================================
   * 面板开关
   * ============================================================ */

  function openPanel() {
    if (!isTargetPage()) return;
    ui.overlay.hidden = false;
    renderList();
  }

  function closePanel() {
    // 删除过程中也允许关闭面板，后台任务继续跑，重新打开能看到进度
    ui.overlay.hidden = true;
  }

  /* ============================================================
   * 启动
   * ============================================================ */

  function boot() {
    if (!document.body) {
      setTimeout(boot, 300);
      return;
    }
    buildUI();
    syncVisibility();

    // 个人空间是 SPA，切换标签不会重新加载页面，自己盯着 URL 变化
    let lastHref = location.href;
    setInterval(function () {
      if (location.href === lastHref) return;
      lastHref = location.href;
      syncVisibility();
    }, 600);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 暴露到控制台便于排查，不做任何自动化行为
  try {
    if (typeof unsafeWindow !== 'undefined') {
      unsafeWindow.__biliLotteryCleaner = {
        state: state,
        open: openPanel,
        request: request,
        buildRecord: buildRecord,
        settings: settings
      };
    }
  } catch (err) {
    // 部分管理器拿不到 unsafeWindow，忽略
  }
})();
