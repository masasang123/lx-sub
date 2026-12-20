/**
 * @name 网易云补源
 * @description 只管网易云(wy)平台：走 GD音乐台(music.gdstudio.xyz)接口取完整版，VIP 歌不返回试听片段。与五源合一并存导入。
 * @version 1.0.0
 * @author Muse
 */
(function () {
  var lx = globalThis.lx
  var EVENT_NAMES = lx.EVENT_NAMES
  var request = lx.request
  var on = lx.on
  var send = lx.send

  var API = 'https://music-api.gdstudio.xyz/api.php'
  var BR_MAP = { '128k': 128, '320k': 320, flac: 999 }

  function songIdOf(musicInfo) {
    if (!musicInfo) return ''
    if (musicInfo.meta && musicInfo.meta.songId) return String(musicInfo.meta.songId)
    if (musicInfo.songmid) return String(musicInfo.songmid).replace(/^wy_/, '')
    if (musicInfo.id) return String(musicInfo.id).replace(/^wy_/, '')
    return ''
  }

  function durationSec(musicInfo) {
    var interval = musicInfo && musicInfo.interval
    if (!interval) return 0
    var parts = String(interval).split(':').map(function (x) { return parseInt(x, 10) || 0 })
    if (parts.length === 2) return parts[0] * 60 + parts[1]
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
    return 0
  }

  function fetchOnce(id, br) {
    return new Promise(function (resolve, reject) {
      var url = API + '?types=url&source=netease&id=' + encodeURIComponent(id) + '&br=' + br
      request(url, { method: 'GET', timeout: 15000 }, function (err, resp, body) {
        if (err) return reject(err)
        var data = body
        if (typeof data === 'string') {
          try { data = JSON.parse(data) } catch (e) { return reject(new Error('网易云补源接口返回异常')) }
        }
        if (!data || !data.url) return reject(new Error('网易云补源未取到链接'))
        resolve(data)
      })
    })
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms) })
  }

  function getMusicUrl(musicInfo, quality) {
    var id = songIdOf(musicInfo)
    if (!id) return Promise.reject(new Error('网易云补源：缺少歌曲ID'))
    var wantBr = BR_MAP[quality] || 320
    // 接口有限流(50次/5分钟)，控制重试次数：目标音质试两次，再降一档试一次
    var chain = wantBr === 999 ? [999, 320] : wantBr === 320 ? [320, 128] : [128]
    var dur = durationSec(musicInfo)
    // 试听片段通常只有约30/45秒：按128k估算，完整版大小至少应达到整首时长的六成
    var minBytes = dur > 60 ? dur * 16000 * 0.6 : 0

    var attempt = function (index, retried) {
      if (index >= chain.length) return Promise.reject(new Error('网易云补源取链失败'))
      return fetchOnce(id, chain[index]).then(function (data) {
        if (minBytes && data.size && data.size < minBytes) {
          // 疑似试听片段，不返回，继续降档重试；全部不行就报错，交给洛雪自动换源
          if (!retried) return sleep(800).then(function () { return attempt(index, true) })
          return attempt(index + 1, false)
        }
        return data.url
      }).catch(function () {
        if (!retried) return sleep(800).then(function () { return attempt(index, true) })
        return attempt(index + 1, false)
      })
    }
    return attempt(0, false)
  }

  on(EVENT_NAMES.request, function (params) {
    var source = params.source
    var action = params.action
    var info = params.info || {}
    if (source !== 'wy' || action !== 'musicUrl') {
      return Promise.reject(new Error('网易云补源只支持网易云平台'))
    }
    return getMusicUrl(info.musicInfo, info.type)
  })

  send(EVENT_NAMES.inited, {
    sources: {
      wy: {
        type: 'music',
        actions: ['musicUrl'],
        qualitys: ['128k', '320k', 'flac'],
      },
    },
  })
})()
