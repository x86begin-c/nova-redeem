'use strict'
const el = (id) => document.getElementById(id)
const input = el('codes')
const stateNames = {
  unused: '可兑换',
  processing: '待交付',
  fulfilled: '已完成',
  disabled: '已停用',
  expired: '已过期',
  cancelled: '已作废',
  invalid: '未通过',
}
// 兼容较早的主站。如果核对时已暂停，整批提交也跳过该码，避免未经确认核销。
const paused = (row) => row?.state === 'unused' && row.paused === true
const claimable = (row) => row?.state === 'unused' && !paused(row)
const stateName = (row) => (paused(row) ? '暂停兑换' : stateNames[row.state] || '待确认')
const deliveryNames = { demo: '测试商品', stock: '库存直发', manual: '人工交付' }
let query = false,
  multiple = false,
  busy = false,
  results = [],
  raw = [],
  stage = 'input'
const dates = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short',
  timeStyle: 'medium',
  hour12: false,
  timeZone: 'Asia/Shanghai',
})
fetch('/redeem/site.json', { credentials: 'omit', cache: 'no-store' })
  .then((res) => res.json())
  .then((info) => {
    const brand = info.brand
    if (brand) {
      el('brand').textContent = el('footBrand').textContent = brand
      document.title = brand + ' · 兑换中心'
    }
    const label = { local: '本地测试', sandbox: '沙盒环境' }[info.mode]
    if (label) {
      el('env').hidden = false
      el('env').textContent = label
    }
  })
  .catch(() => {})
function make(tag, content, css) {
  const node = document.createElement(tag)
  if (content) node.textContent = content
  if (css) node.className = css
  return node
}
const pattern = /^[A-Z][A-Z0-9]{0,7}(-[A-HJ-NP-Z2-9]{5}){5}$/
function lines() {
  return input.value
    .trim()
    .split(/\r?\n/)
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean)
}
function feedback() {
  const values = lines()
  const format = values.filter((x) => pattern.test(x)).length
  const duplicates = values.length - new Set(values).size
  const text = multiple
    ? values.length + ' / 20 张 · 格式正确 ' + format + (duplicates ? ' · 重复 ' + duplicates : '')
    : format === 1
      ? '格式完整，提交后验证有效性'
      : '请保留前缀和全部分隔符'
  el('codeState').hidden = !input.value
  el('feedback').textContent = text
  el('feedback').classList.toggle(
    'valid',
    format > 0 && format === values.length && !duplicates && values.length <= (multiple ? 20 : 1),
  )
}
function step(n) {
  document.querySelectorAll('.steps li').forEach((node, index) => {
    node.classList.toggle('here', index === n - 1)
    node.classList.toggle('complete', index < n - 1)
    if (index === n - 1) node.setAttribute('aria-current', 'step')
    else node.removeAttribute('aria-current')
  })
}
function error(msg) {
  el('error').textContent = msg
  el('error').hidden = !msg
}
function setTab(newQuery) {
  query = newQuery
  el('redeemTab').setAttribute('aria-pressed', String(!query))
  el('statusTab').setAttribute('aria-pressed', String(query))
  el('heading').textContent = query ? '查询兑换进度' : '兑换你的商品'
  el('intro').textContent = query
    ? '输入原卡密，查看订单进度和交付结果。'
    : '输入卡密，核对商品后即可兑换。'
  document.querySelector('.steps').hidden = query
}
function choose(newQuery = false, batch = false, focus = true) {
  if (busy) return
  setTab(newQuery)
  multiple = batch
  raw = []
  results = []
  stage = 'input'
  el('items').replaceChildren()
  input.value = ''
  feedback()
  error('')
  el('form').hidden = false
  el('results').hidden = true
  el('label').textContent = multiple ? '商品卡密 · 最多 20 张' : '商品卡密'
  el('multiple').textContent = multiple ? '单张输入' : query ? '批量查询' : '批量兑换'
  input.parentElement.classList.toggle('multi', multiple)
  input.rows = multiple ? 5 : 1
  input.wrap = multiple ? 'off' : 'soft'
  input.maxLength = multiple ? 1280 : 64
  input.placeholder = multiple ? '每行粘贴一张卡密' : '请粘贴完整卡密'
  el('verify').querySelector('span').textContent = query ? '查询订单' : '验证卡密'
  step(1)
  if (focus) input.focus()
}
function timestamp(label, at) {
  const block = make('small', null, 'timestamp')
  const value = new Date(at)
  if (!Number.isFinite(value.getTime())) return make('small', label + '待核对')
  const time = make('time', dates.format(value))
  time.dateTime = value.toISOString()
  block.append(make('span', label + '（北京时间）'), time)
  return block
}
function show() {
  el('form').hidden = true
  el('results').hidden = false
  const preview = stage === 'preview'
  const count = results.filter(claimable).length
  const onHold = results.some(paused)
  const delivered = results.filter((x) => x.state === 'fulfilled').length
  const waiting = results.filter((x) => x.state === 'processing').length
  const invalid = results.some((x) => x.state === 'invalid')
  const old = delivered + waiting
  el('resultTitle').textContent = preview ? '核对商品' : query ? '查询结果' : '兑换结果'
  const summary = el('overview')
  summary.hidden = results.length <= 1
  summary.replaceChildren(
    ...[
      ['可兑换', count],
      ['已完成', delivered],
      ['待交付', waiting],
      ['需核对', results.length - old - count],
    ].map(([title, n]) => {
      const cell = make('div')
      cell.append(make('b', String(n)), make('small', title))
      return cell
    }),
  )
  const container = el('items')
  container.replaceChildren()
  results.forEach((x, index) => {
    const item = make('article', null, 'item')
    const title = make('div', null, 'labelrow')
    const prefix = results.length > 1 ? String(index + 1).padStart(2, '0') + ' · ' : ''
    title.append(
      make('h3', prefix + (x.title ? x.brand + ' ' + x.title : '卡密验证失败')),
      make('span', stateName(x), 'badge ' + (paused(x) ? 'paused' : x.state)),
    )
    item.append(title)
    if (x.countryName && x.currency)
      item.append(make('small', '付款地区 · ' + x.countryName + '（' + x.currency + '）'))
    if (x.error) {
      item.append(make('div', x.error, 'bad'))
      if (x.unconfirmed) item.append(make('small', '请先查询原卡密，避免重复操作。'))
    } else {
      item.append(make('p', x.hint + '　·　' + deliveryNames[x.method]))
      if (x.expires && ['unused', 'disabled', 'expired'].includes(x.state))
        item.append(timestamp('有效期至', x.expires))
      if (x.orderId) item.append(make('small', '订单号 ' + x.orderId))
      if (x.claimed) item.append(timestamp('兑换时间', x.claimed))
      if (x.state === 'processing')
        item.append(make('p', '商家正在处理。请保存原卡密，稍后查看交付结果。'))
      if (paused(x))
        item.append(make('p', '商品暂不可兑换，卡密尚未核销。请保留原卡密，稍后重新验证或联系商家。'))
      if (x.method === 'demo' && claimable(x))
        item.append(make('p', '此商品仅生成模拟凭证，不会开通真实订阅。'))
      if (x.delivery) {
        const block = make('div', null, 'delivery'),
          copy = make('button', '复制', 'link')
        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(x.delivery)
            copy.textContent = '已复制'
          } catch {
            copy.textContent = '请手动复制'
          }
        }
        block.append(make('span', x.delivery), copy)
        item.append(block)
      }
    }
    container.append(item)
  })
  step(preview ? 2 : 3)
  el('resultTitle').focus({ preventScroll: true })
  el('resultTitle').scrollIntoView({ block: 'nearest' })
  el('resume').hidden = preview || count === 0
  el('resume').textContent = (query ? '前往兑换' : '继续兑换') + ' · ' + count + ' 张可用'
  el('confirm').hidden = !preview || count === 0
  el('confirm').textContent = count > 1 ? '确认兑换 ' + count + ' 张' : '确认兑换'
  el('save').hidden = !results.some((x) => x.orderId)
  el('refresh').hidden = preview && !old && !invalid && !onHold
  el('refresh').textContent = preview ? (onHold ? '重新验证' : '查询结果') : '刷新结果'
  el('tip').textContent = preview
    ? count
      ? '本次将核销 ' + count + ' 张可用卡密，其他卡密会跳过。兑换后不可撤销。'
      : onHold
        ? '暂停的卡密未扣款，无需重新购买。'
        : old
          ? '已兑换的卡密可以直接查询结果。'
          : '没有可兑换的卡密，请核对输入或联系商家。'
    : '已完成 ' +
      delivered +
      ' 张，待交付 ' +
      waiting +
      ' 张。' +
      (invalid
        ? '部分请求未完成，请先刷新结果。'
        : count
          ? '可用卡密需再次核对并确认，已核销的卡密会跳过。'
          : onHold
            ? '暂停的卡密仍有效，请保留原码，稍后刷新结果。'
            : '请保存原卡密以备查单。')
}
async function send(route, code) {
  try {
    const r = await fetch('/api/v1/cdk/' + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Nova-Request': '1' },
      credentials: 'omit',
      cache: 'no-store',
      body: JSON.stringify({ code }),
      signal: AbortSignal.timeout(16000),
    })
    const data = await r.json()
    if (!r.ok) return { state: 'invalid', error: data.message || '请求未完成，请稍后再试' }
    if (!Object.hasOwn(stateNames, data.state)) throw Error()
    return data
  } catch {
    return { state: 'invalid', unconfirmed: true, error: '暂未收到结果，请用原卡密重新查询。' }
  }
}
async function submit(route) {
  if (busy) return
  busy = true
  const btn = stage === 'input' ? el('verify') : route === 'redeem' ? el('confirm') : el('refresh')
  const txt = btn.querySelector('span') || btn,
    prior = txt.textContent
  const controls = Array.from(
    document.querySelectorAll('form button,.chooser button,#results button,#codes'),
  )
  for (const e of controls) e.disabled = true
  const old = results.slice()
  const progress = el('progress')
  progress.max = raw.length
  progress.value = 0
  progress.hidden = raw.length < 2
  el('results').setAttribute('aria-busy', 'true')
  try {
    const next = []
    for (let i = 0; i < raw.length; i++) {
      txt.textContent = '处理中 ' + (i + 1) + ' / ' + raw.length
      // 继续兑换时不重发已完成的请求，也不因另一张请求失败而丢失交付凭证。
      const priorItem = old[i]
      if (route !== 'status' && priorItem?.state === 'fulfilled' && priorItem.delivery) {
        next.push(priorItem)
      } else {
        const skip = route === 'redeem' && !claimable(priorItem)
        const recheck = route === 'preview' && priorItem?.orderId
        next.push(await send(skip || recheck ? 'status' : route, raw[i]))
      }
      progress.value = i + 1
    }
    results = next
    input.value = ''
    stage = route === 'preview' ? 'preview' : 'done'
  } finally {
    for (const e of controls) e.disabled = false
    txt.textContent = prior
    progress.hidden = true
    el('results').setAttribute('aria-busy', 'false')
    busy = false
  }
  show()
}
el('form').onsubmit = (event) => {
  event.preventDefault()
  if (busy) return
  const values = lines()
  if (!values.length || values.length > (multiple ? 20 : 1))
    return error(multiple ? '每次请输入 1 至 20 张卡密' : '单张模式只接受一张完整卡密')
  if (values.some((x) => !pattern.test(x)))
    return error('卡密格式有误，请保留前缀和分隔符，只输入商品卡密。')
  if (new Set(values).size !== values.length) return error('卡密列表中有重复项，请删除后重试。')
  raw = values
  error('')
  void submit(query ? 'status' : 'preview')
}
// 查询与刷新均不核销。用户主动继续后，保留已交付的凭证，返回核对步骤。
el('resume').onclick = () => {
  if (busy || stage !== 'done' || !results.some(claimable)) return
  setTab(false)
  stage = 'preview'
  show()
}
el('confirm').onclick = () => {
  if (stage === 'preview') void submit('redeem')
}
el('refresh').onclick = () =>
  void submit(stage === 'preview' && results.some(paused) ? 'preview' : 'status')
el('save').onclick = () => {
  const data = results
    .map((x) =>
      [
        x.hint,
        x.brand,
        x.title,
        x.countryName,
        x.currency,
        stateName(x),
        x.orderId,
        x.delivery || x.error || '',
      ]
        .filter(Boolean)
        .join('  '),
    )
    .join('\r\n')
  const link = make('a')
  link.href = URL.createObjectURL(new Blob(['\uFEFF' + data], { type: 'text/plain;charset=utf-8' }))
  link.download = '兑换结果-' + Date.now() + '.txt'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1500)
}
el('again').onclick = () => choose(query, multiple)
el('multiple').onclick = () => {
  const text = input.value
  if (multiple && (lines().length > 1 || text.length > 64))
    return error('请先清空多余卡密，再切换为单张。')
  choose(query, !multiple)
  input.value = text
  feedback()
}
el('reset').onclick = () => {
  input.value = ''
  feedback()
  error('')
  input.focus()
}
function switchTab(newQuery) {
  if (busy || newQuery === query) return
  const text = stage === 'input' ? input.value : ''
  choose(newQuery, multiple)
  input.value = text
  feedback()
}
el('redeemTab').onclick = () => switchTab(false)
el('statusTab').onclick = () => switchTab(true)
el('help').onclick = () => el('guide').showModal()
el('close').onclick = el('understood').onclick = () => el('guide').close()
el('paste').onclick = async () => {
  try {
    const text = (await navigator.clipboard.readText()).trim()
    if (busy || stage !== 'input') return
    if (text.length > 1280 || (!multiple && (text.includes('\n') || text.length > 64)))
      return error('内容过长或有多张卡密，请检查剪贴板或切换批量模式。')
    input.value = text
    feedback()
    input.focus()
    error('')
  } catch {
    input.focus()
    error('未获得剪贴板读取权限，请手动粘贴。')
  }
}
input.addEventListener('input', () => {
  feedback()
  error('')
})
window.addEventListener('pageshow', (e) => {
  if (e.persisted) choose(false, false, false)
})
choose(false, false, false)
