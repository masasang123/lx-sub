/**
 * @name 优化候选源（试用）
 * @description 并行竞速+总时限+试听拦截+音质降级；对照六源合一/星海的实验版，备用试用
 * @version 0.1.0
 * @author Muse
 */
(function () {
  var lx = globalThis.lx
  var EVENT_NAMES = lx.EVENT_NAMES
  var request = lx.request
  var on = lx.on
  var send = lx.send

  // App 侧取链硬超时 20 秒（core/init/userApi/index.ts），源内总预算压到 13 秒，
  // 留出 App 自动换平台再试一次的时间；单个后端 5 秒封顶，不再串行耗满。
  var TOTAL_BUDGET_MS = 13000
  var BACKEND_TIMEOUT_MS = 5000
  var GUARD_TIMEOUT_MS = 3000

  function req(url, options) {
    return new Promise(function (resolve, reject) {
      var abort = null
      var done = false
      try {
        abort = request(url, options || {}, function (err, resp, body) {
          if (done) return
          done = true
          if (err) return reject(err)
          resolve({ resp: resp || {}, body: body != null ? body : (resp && resp.body) })
        })
      } catch (e) { return reject(e) }
      // 供竞速取消用：把 abort 挂在 promise 上
      resolve._abort = abort
    })
  }
  // 带取消句柄的请求：返回 {promise, cancel}
  function reqC(url, options) {
    var cancelFn = null
    var promise = new Promise(function (resolve, reject) {
      try {
        cancelFn = request(url, options || {}, function (err, resp, body) {
          if (err) return reject(err)
          resolve({ resp: resp || {}, body: body != null ? body : (resp && resp.body) })
        })
      } catch (e) { reject(e) }
    })
    return { promise: promise, cancel: function () { try { if (cancelFn) cancelFn() } catch (e) {} } }
  }

  function parseBody(body) {
    if (typeof body === 'string') {
      var t = body.trim()
      if (/^[[{]/.test(t)) { try { return JSON.parse(t) } catch (e) { return body } }
    }
    return body
  }
  function durationSec(info) {
    var interval = info && info.interval
    if (!interval) return 0
    var parts = String(interval).split(':').map(function (x) { return parseInt(x, 10) || 0 })
    if (parts.length === 2) return parts[0] * 60 + parts[1]
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
    return 0
  }
  function songId(info) {
    if (!info) return ''
    if (info.meta && info.meta.songId) return String(info.meta.songId)
    return String(info.songmid || info.id || info.hash || '')
  }
  // 各音质每秒字节下限（留足余量，只拦 30/45 秒试听片段这类明显短文件）
  var BYTES_PER_SEC = { '128k': 16000, '192k': 24000, '320k': 40000, flac: 70000, flac24bit: 100000 }
  function minBytes(quality, dur) {
    if (!dur || dur < 60) return 0
    return dur * (BYTES_PER_SEC[quality] || 16000) * 0.5
  }
  function isOfficialCdn(url) {
    return /\.(qq\.com|kuwo\.cn|126\.net|163\.com|migu\.cn|kugou\.com|kgimg\.com|msstatic\.com)(\/|$|:)/i.test(url) ||
      /music\.126\.net|stream\.qqmusic|kw-[a-z]+\.kuwo\.cn/i.test(url)
  }

  // 守卫探针：Range 取文件头，核对状态/总大小/文件头。
  // 试听片段文件头也是真音频，只能靠总大小 vs 整首时长拦；总大小拿不到时放行（不误杀）。
  function guard(url, quality, dur) {
    if (!/^https?:\/\//i.test(url)) return Promise.reject(new Error('guard: bad url'))
    var need = minBytes(quality, dur)
    var r = reqC(url, {
      method: 'GET', timeout: GUARD_TIMEOUT_MS, binary: true,
      headers: { Range: 'bytes=0-2047' },
    })
    return r.promise.then(function (out) {
      var resp = out.resp
      var status = resp.statusCode || 0
      if (status !== 200 && status !== 206) throw new Error('guard: http ' + status)
      var headers = resp.headers || {}
      var cr = headers['content-range'] || headers['Content-Range'] || ''
      var total = 0
      if (cr && cr.indexOf('/') > -1) total = parseInt(cr.split('/')[1], 10) || 0
      if (!total && status === 200) total = parseInt(headers['content-length'] || headers['Content-Length'] || '0', 10) || 0
      if (need && total && total < need) throw new Error('guard: 疑似试听片段 total=' + total + ' need>=' + Math.round(need))
      var body = out.body
      var magicOk = true
      if (body && typeof body === 'object' && body.length != null && typeof body[0] === 'number') {
        var b0 = body[0], b1 = body[1], b2 = body[2], b3 = body[3]
        magicOk = (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) || // ID3
          (b0 === 0x66 && b1 === 0x4c && b2 === 0x61 && b3 === 0x43) || // fLaC
          (b0 === 0x4f && b1 === 0x67 && b2 === 0x67 && b3 === 0x53) || // OggS
          (b0 === 0xff && (b1 & 0xe0) === 0xe0) // mp3 frame / mgg 加密头不在此列
      } else if (typeof body === 'string' && body.length > 4) {
        magicOk = /^(ID3|fLaC|OggS)/.test(body) || body.charCodeAt(0) === 0xff
      }
      if (!magicOk) throw new Error('guard: unknown magic')
      return url
    })
  }

  // ---- 后端：每个返回 Promise<url>，失败抛错 ----
  function backendWyGD(info, quality) {
    var brMap = { '128k': 128, '192k': 192, '320k': 320, flac: 740, flac24bit: 999 }
    var url = 'https://music-api.gdstudio.xyz/api.php?types=url&source=netease&id=' +
      encodeURIComponent(songId(info)) + '&br=' + (brMap[quality] || 320)
    return req(url, { method: 'GET', timeout: BACKEND_TIMEOUT_MS }).then(function (out) {
      var data = parseBody(out.body)
      if (!data || !data.url) throw new Error('GD 无链接')
      var need = minBytes(quality, durationSec(info))
      if (need && data.size && data.size < need) throw new Error('GD 疑似试听 size=' + data.size)
      return data.url
    })
  }
  function backendWyOfficial(info, quality) {
    var brMap = { '128k': 128000, '192k': 192000, '320k': 320000, flac: 999000, flac24bit: 999000 }
    var id = songId(info)
    var url = 'https://music.163.com/api/song/enhance/player/url?id=' + id +
      '&ids=' + encodeURIComponent('[' + id + ']') + '&br=' + (brMap[quality] || 320000)
    return req(url, { method: 'GET', timeout: BACKEND_TIMEOUT_MS, headers: { Referer: 'https://music.163.com' } })
      .then(function (out) {
        var data = parseBody(out.body)
        var item = data && data.data && data.data[0]
        if (!item || !item.url) throw new Error('网易官方无链接')
        if (item.freeTrialInfo) throw new Error('网易官方试听片段')
        var need = minBytes(quality, durationSec(info))
        if (need && item.size && item.size < need) throw new Error('网易官方疑似试听 size=' + item.size)
        return item.url
      })
  }
  function backendKwOfficial(info, quality) {
    // 酷我官方 anti.s：mp3 给 128k 档；更高音质官方直链常 refuse，交给降级链落到 128k
    var rid = String(info.rid || info.musicrid || songId(info)).replace(/^MUSIC_/, '')
    var format = quality === 'flac' || quality === 'flac24bit' ? 'flac' : 'mp3'
    var url = 'https://antiserver.kuwo.cn/anti.s?type=convert_url&rid=' + encodeURIComponent(rid) +
      '&format=' + format + '&response=url'
    return req(url, { method: 'GET', timeout: BACKEND_TIMEOUT_MS }).then(function (out) {
      var text = typeof out.body === 'string' ? out.body.trim() : ''
      if (!/^https?:\/\//i.test(text)) throw new Error('酷我官方无链接: ' + text.slice(0, 40))
      return text
    })
  }
  // 星海后端（yy.zddyr.top）：tx/kg/kw/mg 共用，参数格式照星海明文脚本
  var deviceId = 'lx-candidate-' + Math.random().toString(36).substring(2, 8)
  function backendXinghai(source, info, quality) {
    var map = { tx: 'qq', mg: 'migu', kw: 'kw', kg: 'kg', wy: 'wy' }
    var backendSource = map[source] || source
    var params = {}
    if (backendSource === 'kg') {
      var types = info._types || {}
      params.source = 'kg'
      params.quality = quality || ''
      params.songmid = info.songmid || info.id || ''
      params.albumId = info.albumId || ''
      params.mainHash = info.hash || ''
      if (types[quality] && types[quality].hash) params.hash = types[quality].hash
    } else {
      params.source = backendSource
      params.name = info.name || ''
      params.singer = info.singer || ''
      params.songmid = info.songmid || info.id || ''
      params.interval = info.interval || ''
      params.albumName = info.albumName || info.album || ''
      params.quality = quality || ''
    }
    var query = Object.keys(params).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k])
    }).join('&')
    var token = ''
    try {
      var payload = JSON.stringify({
        device_id: deviceId, ip: '0.0.0.0',
        timestamp: Math.floor(Date.now() / 1000),
        random: Math.random().toString(36).substring(2, 12),
      })
      token = lx.utils && lx.utils.buffer
        ? lx.utils.buffer.bufToString(lx.utils.buffer.from(payload, 'utf-8'), 'base64')
        : payload
    } catch (e) {}
    return req('https://yy.zddyr.top/lx/api/?' + query, {
      method: 'GET', timeout: BACKEND_TIMEOUT_MS,
      headers: { 'X-Token': token, 'X-Client': 'OptimizedCandidate/0.1.0 (Android)' },
    }).then(function (out) {
      var data = parseBody(out.body)
      if (!data || data.code !== 200 || !data.url) throw new Error('星海后端无链接')
      return data.url
    })
  }
  function backendTxVkeys(info, quality) {
    var id = parseInt(info.id, 10)
    if (!id) return Promise.reject(new Error('vkeys 需要数字 id'))
    var qMap = { '128k': 128, '192k': 192, '320k': 320, flac: 999, flac24bit: 999 }
    var url = 'https://api.vkeys.cn/music/tencent/song/link?id=' + id + '&quality=' + (qMap[quality] || 128)
    return req(url, { method: 'GET', timeout: BACKEND_TIMEOUT_MS }).then(function (out) {
      var data = parseBody(out.body)
      var u = data && data.data && (data.data.url || data.data.link || data.data)
      if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) throw new Error('vkeys 无链接')
      return u
    })
  }

  function backendsFor(source, info, quality) {
    switch (source) {
      case 'wy': return [
        function () { return backendWyGD(info, quality) },
        function () { return backendWyOfficial(info, quality) },
        function () { return backendXinghai(source, info, quality) },
      ]
      case 'kw': return [
        function () { return backendKwOfficial(info, quality) },
        function () { return backendXinghai(source, info, quality) },
      ]
      case 'tx': return [
        function () { return backendXinghai(source, info, quality) },
        function () { return backendTxVkeys(info, quality) },
      ]
      case 'kg':
      case 'mg': return [
        function () { return backendXinghai(source, info, quality) },
      ]
      default: return []
    }
  }

  // 并行竞速：错峰启动（0/700/1400ms），第一个过守卫的赢；
  // 官方 CDN 链接优先——非官方链接先扣住 1.5 秒等官方的，超时才用（防代理中途断流）。
  function raceBackends(source, info, quality, deadline) {
    var factories = backendsFor(source, info, quality)
    var dur = durationSec(info)
    return new Promise(function (resolve, reject) {
      if (!factories.length) return reject(new Error('不支持的平台 ' + source))
      var settled = false
      var pending = factories.length
      var heldNonOfficial = null
      var holdTimer = null
      var errors = []
      function finish(url) {
        if (settled) return
        settled = true
        if (holdTimer) clearTimeout(holdTimer)
        resolve(url)
      }
      function maybeReject() {
        if (settled || pending > 0) return
        if (heldNonOfficial) return finish(heldNonOfficial)
        reject(new Error('全部后端失败: ' + errors.join('; ').slice(0, 180)))
      }
      factories.forEach(function (factory, idx) {
        setTimeout(function () {
          if (settled) return
          if (Date.now() > deadline) { pending--; errors.push('超总预算未启动'); return maybeReject() }
          factory().then(function (url) {
            return guard(url, quality, dur)
          }).then(function (url) {
            pending--
            if (settled) return
            if (isOfficialCdn(url) || pending === 0) return finish(url)
            if (!heldNonOfficial) {
              heldNonOfficial = url
              holdTimer = setTimeout(function () { finish(heldNonOfficial) }, 1500)
            }
            maybeReject()
          }).catch(function (err) {
            pending--
            errors.push(String(err && err.message || err).slice(0, 60))
            maybeReject()
          })
        }, idx * 700)
      })
      setTimeout(function () {
        if (settled) return
        if (heldNonOfficial) return finish(heldNonOfficial)
        settled = true
        reject(new Error('源内总时限 ' + TOTAL_BUDGET_MS + 'ms 到，主动放弃交 App 换平台'))
      }, Math.max(0, deadline - Date.now()))
    })
  }

  var QUALITY_CHAIN = {
    flac24bit: ['flac24bit', 'flac', '320k', '128k'],
    flac: ['flac', '320k', '128k'],
    '320k': ['320k', '128k'],
    '192k': ['192k', '128k'],
    '128k': ['128k'],
  }
  function getMusicUrl(source, info, quality) {
    var chain = QUALITY_CHAIN[quality] || ['128k']
    var deadline = Date.now() + TOTAL_BUDGET_MS
    var attempt = function (i) {
      if (i >= chain.length) return Promise.reject(new Error('各音质均取链失败'))
      return raceBackends(source, info, chain[i], deadline).catch(function (err) {
        if (Date.now() > deadline - 1500) throw err
        return attempt(i + 1) // 音质降级：App 只问一档，源内自己降，不让整首失败
      })
    }
    return attempt(0)
  }

  on(EVENT_NAMES.request, function (params) {
    if (!params || params.action !== 'musicUrl') {
      return Promise.reject(new Error('优化候选源只支持 musicUrl'))
    }
    var info = (params.info && params.info.musicInfo) || {}
    return getMusicUrl(params.source, info, (params.info && params.info.type) || '128k')
  })

  send(EVENT_NAMES.inited, {
    status: true,
    sources: {
      tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac', 'flac24bit'] },
      wy: { name: '网易云', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac', 'flac24bit'] },
      kg: { name: '酷狗', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac', 'flac24bit'] },
      kw: { name: '酷我', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac', 'flac24bit'] },
      mg: { name: '咪咕', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k', 'flac'] },
    },
  })
})()
