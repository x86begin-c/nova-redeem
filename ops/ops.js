'use strict'
const $ = (id) => document.getElementById(id)
const money = (n) => '$' + (n / 100).toFixed(2)
const statusText = {
  unused: '可兑换',
  processing: '待交付',
  fulfilled: '已完成',
  disabled: '已停用',
  cancelled: '已作废',
  expired: '已过期',
}
const actionText = { disable: '停用', enable: '恢复', cancel: '作废' }
const modeText = { demo: '本地测试，不开通真实订阅', stock: '库存直发', manual: '人工交付' }
let plans = [],
  page = 1,
  orders = false,
  profile = null,
  current = null,
  busy = false,
  sequence = 0,
  signTimer = 0
function node(tag, value, css) {
  const x = document.createElement(tag)
  if (value) x.textContent = value
  if (css) x.className = css
  return x
}
function error(msg = '') {
  $('error').textContent = msg
  $('error').hidden = !msg
  if (msg) $('error').scrollIntoView({ block: 'nearest' })
}
function clear() {
  clearTimeout(signTimer)
  sequence++
  profile = null
  plans = []
  current = null
  $('result').close()
  $('confirm').close()
  $('raw').value = ''
  $('password').value = ''
  $('list').replaceChildren()
  $('desk').hidden = true
  $('logout').hidden = true
  $('login').hidden = false
}
async function api(path, body = {}, id = '') {
  let r, data
  try {
    r = await fetch('/ops/api/' + path, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(17000),
      headers: {
        'Content-Type': 'application/json',
        'X-Nova-Request': '1',
        ...(id ? { 'Idempotency-Key': id } : {}),
      },
      body: JSON.stringify(body),
    })
    data = await r.json()
  } catch {
    throw new Error('未能确认请求结果，请核对平台记录后重试。')
  }
  if (r.status === 401) clear()
  if (!r.ok || data.error)
    throw Object.assign(new Error(data.message || '请求未完成'), {
      definitive: r.status >= 400 && r.status < 500,
    })
  return data.data || data
}
async function run(fn) {
  if (busy) return
  busy = true
  error()
  try {
    await fn()
  } catch (e) {
    error(e.message)
  } finally {
    busy = false
  }
}
function selected() {
  return plans.find((x) => x.plan === $('plan').value)
}
function cost() {
  const p = selected(),
    qty = Number($('count').value),
    sum = p ? qty * p.price : 0
  $('detail').textContent = p
    ? modeText[p.method] +
      ' · 单价 ' +
      money(p.price) +
      (p.method === 'stock' ? ' · 可用 ' + p.stock + ' 件' : '')
    : '没有在售规格'
  $('total').textContent = '确认从平台钱包扣除 ' + money(sum) + '，发码后未使用的卡密可作废退款。'
  $('submit').disabled =
    !p ||
    !profile?.scopes.includes('cdk:issue') ||
    !$('ok').checked ||
    qty < 1 ||
    qty > 200 ||
    (p.method === 'stock' && p.stock < qty) ||
    sum > profile.daily - profile.used
}
function fill(reset = true) {
  const previous = $('plan').value
  $('plan').replaceChildren(
    ...plans
      .filter((x) => x.brand === $('brand').value)
      .map((p) => new Option(p.title + ' · ' + money(p.price), p.plan)),
  )
  if (!reset && Array.from($('plan').options).some((x) => x.value === previous))
    $('plan').value = previous
  $('ok').checked = false
  cost()
}
function choose(admin) {
  orders = admin
  page = 1
  $('cards').setAttribute('aria-pressed', String(!orders))
  $('orders').setAttribute('aria-pressed', String(orders))
}
function control(row, action) {
  if (busy) return
  $('text').textContent =
    actionText[action] +
    ' ' +
    row.hint +
    ' · ' +
    row.brand +
    ' ' +
    row.title +
    '。' +
    (action === 'cancel'
      ? '将永久失效，退回 ' + money(row.unit) + ' 至平台钱包。'
      : '操作后将立即生效。')
  const id = crypto.randomUUID()
  $('apply').onclick = () =>
    void run(async () => {
      $('confirm').close()
      await api('control', { ids: [row.id], action }, id)
      await load()
    })
  $('confirm').showModal()
}
async function historyRows() {
  const mark = ++sequence
  const data = await api(orders ? 'cdk-orders' : 'cdks', { page })
  if (mark !== sequence || !profile) return
  const list = $('list')
  list.replaceChildren()
  if (!data.items.length) list.append(node('p', '暂无记录'))
  for (const row of data.items) {
    const article = node('article'),
      left = node('div'),
      buttons = node('div', '', 'actions')
    left.append(
      node('b', row.brand + ' · ' + row.title),
      node('p', row.hint + '　' + money(row.unit)),
      node('p', orders ? '订单 ' + row.orderId : '批次 ' + row.batch),
      node(
        'p',
        (orders ? '兑换时间 ' : '到期时间 ') +
          new Date(orders ? row.claimed : row.expires).toLocaleString('zh-CN'),
      ),
    )
    buttons.append(node('span', statusText[row.state], 'status'))
    if (!orders && profile.scopes.includes('cdk:manage')) {
      const actions =
        { unused: ['disable', 'cancel'], disabled: ['enable', 'cancel'], expired: ['cancel'] }[
          row.state
        ] || []
      for (const action of actions) {
        const b = node('button', actionText[action], 'link')
        b.onclick = () => control(row, action)
        buttons.append(b)
      }
    }
    article.append(left, buttons)
    list.append(article)
  }
  $('page').textContent = '第 ' + page + ' 页 · 共 ' + data.total + ' 条'
  $('next').disabled = page * 30 >= data.total
  $('prev').disabled = page === 1
}
async function load() {
  const who = await api('me')
  profile = who
  $('env').textContent = who.mode === 'local' ? '本地测试' : '沙盒环境'
  $('quota').textContent =
    '当日密钥额度已用 ' +
    money(who.used) +
    ' / ' +
    money(who.daily) +
    (who.scopes.includes('cdk:issue') ? '' : ' · 仅查询')
  if (!who.scopes.includes('cdk:read')) throw Error('请为密钥开启 cdk:read 权限')
  plans = await api('plans')
  const brands = Array.from(new Set(plans.map((p) => p.brand)))
  const previous = $('brand').value
  $('brand').replaceChildren(...brands.map((b) => new Option(b, b)))
  if (brands.includes(previous)) $('brand').value = previous
  fill(false)
  await historyRows()
}

const inflight = 'nova.redeem.request'
async function initialize() {
  const info = await api('session')
  $('name').textContent = info.brand
  $('login').hidden = info.signed
  $('auth').hidden = !info.enabled
  $('desk').hidden = !info.signed
  $('logout').hidden = !info.signed
  if (!info.enabled)
    $('note').textContent =
      '此站仅开放兑换。商家可在主站生成卡密，或在服务器设置分销密钥与运营密码以开启独立后台。'
  if (!info.signed) return
  clearTimeout(signTimer)
  signTimer = setTimeout(() => {
    clear()
    error('本次登录已到期，请重新登录。')
  }, 1800000)
  await load()
  const pending = sessionStorage.getItem(inflight)
  if (pending) {
    const { id, body } = JSON.parse(pending)
    const p = plans.find((x) => x.plan === body.plan)
    if (p) {
      $('brand').value = p.brand
      fill()
      for (const k of ['plan', 'count', 'days', 'prefix']) $(k).value = body[k]
      cost()
    }
    uncertain(id)
  }
}
function uncertain(id) {
  $('uncertain').hidden = false
  $('uncertain').textContent =
    '请求 ' + id + ' 尚未核对。请在主站的卡密分销页按此编号查找批次。以原参数提交会重用此请求。'
}
$('auth').onsubmit = (e) => {
  e.preventDefault()
  void run(async () => {
    const pw = $('password').value
    $('password').value = ''
    await api('login', { password: pw })
    await initialize()
  })
}
$('logout').onclick = () =>
  void run(async () => {
    try {
      await api('logout')
    } finally {
      clear()
    }
  })
$('refresh').onclick = () => void run(load)
$('cards').onclick = () =>
  void run(async () => {
    choose(false)
    await historyRows()
  })
$('orders').onclick = () =>
  void run(async () => {
    choose(true)
    await historyRows()
  })
$('next').onclick = () =>
  void run(async () => {
    page++
    await historyRows()
  })
$('prev').onclick = () =>
  void run(async () => {
    page = Math.max(1, page - 1)
    await historyRows()
  })
$('brand').onchange = () => fill()
for (const id of ['plan', 'count', 'prefix', 'days'])
  $(id).oninput = () => {
    $('ok').checked = false
    cost()
  }
$('ok').onchange = cost
$('cancel').onclick = () => $('confirm').close()
$('issue').onsubmit = (e) => {
  e.preventDefault()
  void run(async () => {
    const p = selected()
    if (!p || !$('ok').checked) return
    const body = {
      plan: p.plan,
      revision: p.revision,
      count: Number($('count').value),
      days: Number($('days').value),
      prefix: $('prefix').value.toUpperCase(),
      fundingConfirmed: true,
    }
    const pending = JSON.parse(sessionStorage.getItem(inflight) || 'null')
    if (pending && JSON.stringify(body) !== JSON.stringify(pending.body)) {
      if (
        !window.confirm(
          '上一笔请求 ' + pending.id + ' 尚未确认。请先核对发码记录，确认要开始一笔不同的新请求吗？',
        )
      )
        return
    }
    const id =
      pending && JSON.stringify(body) === JSON.stringify(pending.body) ? pending.id : crypto.randomUUID()
    sessionStorage.setItem(inflight, JSON.stringify({ id, body }))
    $('submit').disabled = true
    try {
      current = await api('issue', body, id)
      sessionStorage.removeItem(inflight)
      $('uncertain').hidden = true
      $('batch').textContent =
        current.brand +
        ' ' +
        current.title +
        ' · ' +
        current.id +
        ' · 可用 ' +
        current.codes.length +
        ' 张'
      $('raw').value = current.codes.map((c) => c.code).join('\r\n')
      $('save').disabled = !current.codes.length
      $('result').showModal()
    } catch (err) {
      if (err.definitive) {
        sessionStorage.removeItem(inflight)
        $('uncertain').hidden = true
      } else uncertain(id)
      throw err
    } finally {
      $('ok').checked = false
      cost()
    }
    choose(false)
    await load()
  })
}
$('done').onclick = () => $('result').close()
$('result').onclose = () => {
  $('raw').value = ''
  current = null
}
$('save').onclick = () => {
  if (!current) return
  const a = node('a')
  a.href = URL.createObjectURL(new Blob([$('raw').value + '\r\n'], { type: 'text/plain;charset=utf-8' }))
  a.download = 'CDK-' + current.id + '.txt'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1500)
}
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload()
})
void run(initialize)
