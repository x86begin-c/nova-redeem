'use strict'
const $ = (id) => document.getElementById(id)
const money = (n) => '$' + (n / 100).toFixed(2)
const statusText = {
  unused: '可兑换',
  paused: '暂停兑换',
  retry: '待重试',
  processing: '待交付',
  fulfilled: '已完成',
  disabled: '已停用',
  cancelled: '已作废',
  expired: '已过期',
}
function cardState(row) {
  if (row.state !== 'unused') return row.state
  if (row.maximumCharge != null && (row.currentCharge == null || row.currentCharge > row.maximumCharge))
    return 'paused'
  return row.lastFailure ? 'retry' : 'unused'
}
const issueHint = {
  wallet: '请补足主站钱包余额',
  daily: '请核对密钥当日额度',
  limit: '上次实扣超过授权上限',
  market: '上次该地区或规格暂停售卖',
  account: '请核对账户审核状态',
  card: '请核对专用卡和补款条件',
  opening: '请核对可开卡数与待确认订单',
  channel: '上次支付渠道暂不可用',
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
  signTimer = 0,
  sessionVersion = 0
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
  sessionVersion++
  sequence++
  profile = null
  plans = []
  current = null
  $('result').close()
  $('confirm').close()
  $('raw').value = ''
  $('password').value = ''
  $('request').value = ''
  $('lookup').open = false
  $('lookupStatus').textContent = '只查批次和费用，不重新发码或扣款。'
  $('uncertain').hidden = true
  $('ok').checked = false
  $('batch').textContent = ''
  $('text').textContent = ''
  $('apply').onclick = null
  $('list').replaceChildren()
  $('desk').hidden = true
  $('logout').hidden = true
  $('login').hidden = false
}
async function api(path, body = {}, id = '') {
  const version = sessionVersion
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
  if (version !== sessionVersion) throw new Error('登录状态已变化，请重新登录并核对结果。')
  if (r.status === 401) clear()
  if (!r.ok || data.error)
    throw Object.assign(new Error(data.message || '请求未完成'), {
      status: r.status,
      definitive: r.status >= 400 && r.status < 500 && ![401, 408, 429].includes(r.status),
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
function basePlan() {
  return plans.find((x) => x.plan === $('plan').value)
}
function selected() {
  const p = basePlan()
  if (!p?.markets) return p
  const choice = p.markets.find((x) => x.paymentCountry === $('country').value && x.enabled)
  return choice ? { ...p, ...choice } : undefined
}
function regionText(m) {
  return m.countryName ? m.countryName + ' · ' + m.currency : '默认地区'
}
function fillRegions(code = $('country').value) {
  const p = basePlan()
  const offers = p?.markets?.filter((m) => m.enabled) || []
  const control = $('country')
  $('marketLabel').hidden = !offers.length
  control.disabled = !offers.length
  control.replaceChildren(
    ...offers.map((m) => new Option(regionText(m) + ' · ' + money(m.price), m.paymentCountry)),
  )
  if (offers.some((m) => m.paymentCountry === code)) control.value = code
  $('ok').checked = false
  cost()
}
function canFloat(p) {
  const b = p?.cardBudget
  return (
    !!b &&
    Number.isSafeInteger(b.maximumCharge) &&
    b.maximumCharge === p.price + b.buffer &&
    b.maximumCharge <= b.maximumWallet
  )
}
function floating(p) {
  return canFloat(p) && $('billing').value === 'floating'
}
function cost() {
  const p = selected(),
    qty = Number($('count').value)
  const valid = Number.isInteger(qty) && qty >= 1 && qty <= 200
  const quoted =
    p &&
    Number.isSafeInteger(p.serviceFeeUsdMinor) &&
    p.serviceFeeUsdMinor > 0 &&
    Number.isSafeInteger(p.price) &&
    p.price > 0
  const sum = quoted && valid ? qty * p.serviceFeeUsdMinor : 0
  const budget = p?.cardBudget
  const flex = floating(p)
  $('billingLabel').hidden = !canFloat(p)
  $('billing').disabled = !canFloat(p)
  $('deferredLabel').textContent = flex ? '整批商户实扣上限' : '全部兑换所需本金'
  const unavailable =
    budget !== undefined &&
    (!budget ||
      ![budget.buffer, budget.maximumWallet, budget.minimum, budget.openingFee].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      (budget.maximumCharge !== undefined && !canFloat(p)) ||
      !budget.quote)
  const info = $('marketInfo')
  info.hidden = !quoted
  info.replaceChildren()
  if (quoted) {
    const add = (label, value) => {
      const row = node('div')
      row.append(node('span', label), node('b', value))
      info.append(row)
    }
    if (p.currency && p.currency !== 'USD')
      add(
        '当地标价',
        p.currency +
          ' ' +
          (p.localAmount / 10 ** p.precision).toLocaleString('en-US', {
            minimumFractionDigits: p.precision,
            maximumFractionDigits: p.precision,
          }),
      )
    add(flex ? '预计本金 / 张' : '固定本金 / 张', money(p.price))
    if (budget && !unavailable) {
      add('专用卡预留', money(budget.buffer))
      if (flex) add('商户实扣上限 / 张', money(budget.maximumCharge))
      add('卡内目标余额', money(p.price + budget.buffer))
      add('最低入卡金额', money(budget.minimum))
      add('新开卡费用上限', money(budget.openingFee))
      add('单次钱包扣款上限', money(budget.maximumWallet))
      info.append(
        node(
          'small',
          '先用卡内余额，只补差额，余款归发码人。' +
            (flex ? '按兑换时同地区价格结算，超限或停售时暂停。' : ''),
        ),
      )
    }
  }
  const deferred = quoted && valid ? qty * (flex ? budget.maximumCharge : p.price) : 0
  const left = profile ? Math.max(0, profile.daily - profile.used) : 0
  const warning = !p
    ? '当前没有在售规格'
    : unavailable
      ? '此规格暂时没有专用卡报价，请刷新后重新核对。'
      : !quoted
        ? '平台尚未返回分步收费报价，暂不可发码。'
        : !profile?.scopes.includes('cdk:issue')
          ? '当前密钥仅能查询。'
          : !valid
            ? '发码数量为 1 至 200 的整数。'
            : p.method === 'stock' && p.stock < qty
              ? '可用库存不足，请减少数量。'
              : (budget?.maximumWallet ?? p.price) > profile.daily
                ? '单张核销预算超过密钥日限额，无法完成兑换。请先调整限额或选择其他商品。'
                : sum > left
                  ? '今日剩余额度不足，请减少发码数量。'
                  : ''
  $('detail').textContent = quoted
    ? modeText[p.method] +
      ' · 服务费 ' +
      money(p.serviceFeeUsdMinor) +
      ' / 张' +
      (p.method === 'stock' ? ' · 余 ' + p.stock + ' 件' : '')
    : ''
  $('total').textContent =
    quoted && valid
      ? '确认从发码账户扣除 ' +
        money(sum) +
        '。服务费不退。' +
        (budget ? '我同意兑换时按以上预算补款或开专用卡。' : '') +
        (flex
          ? '每张商户实扣最高 ' + money(budget.maximumCharge) + '。'
          : '兑换时每张扣除固定本金 ' + money(p.price) + '。')
      : '请先核对本次报价。'
  $('charge').textContent = quoted && valid ? money(sum) : '—'
  $('deferred').textContent = quoted && valid ? money(deferred) : '—'
  const remind =
    warning ||
    (sum + (budget ? qty * budget.maximumWallet : deferred) > left
      ? '整批当日兑换可能超出剩余额度，请预留额度与钱包余额。'
      : '')
  $('issueWarning').textContent = remind
  $('issueWarning').hidden = !remind
  $('submit').disabled = !!warning || !$('ok').checked
  $('submit').textContent = quoted && valid ? '支付 ' + money(sum) + ' 并发码' : '确认发码'
}
function fill(reset = true) {
  const previous = $('plan').value
  $('plan').replaceChildren(
    ...plans.filter((x) => x.brand === $('brand').value).map((p) => new Option(p.title, p.plan)),
  )
  if (!reset && Array.from($('plan').options).some((x) => x.value === previous))
    $('plan').value = previous
  fillRegions(reset ? '' : $('country').value)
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
      ? row.principal == null
        ? '旧批次将永久失效，按原预付规则退回 ' + money(row.unit) + '。'
        : '该卡密将永久失效，已收服务费不退，尚未兑换的本金不会扣除。'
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
  if (!data.items.length) {
    const empty = node('div', '', 'history-empty')
    empty.append(
      node('b', orders ? '暂无兑换订单' : '还没有发码记录'),
      node(
        'p',
        orders ? '持码人兑换后，订单和交付状态会出现在这里。' : '选择商品，核对服务费后生成第一批卡密。',
      ),
    )
    if (!orders && plans.length && profile.scopes.includes('cdk:issue')) {
      const go = node('button', '选择商品', 'link')
      go.onclick = () => $('brand').focus()
      empty.append(go)
    }
    list.append(empty)
  }
  for (const row of data.items) {
    const article = node('article'),
      left = node('div'),
      buttons = node('div', '', 'actions')
    left.append(
      node('b', row.brand + ' · ' + row.title + (row.countryName ? ' · ' + regionText(row) : '')),
      node(
        'p',
        row.hint +
          '　' +
          (row.principal == null
            ? '旧批次预付 ' + money(row.unit)
            : '服务费 ' +
              money(row.unit) +
              ' · ' +
              (row.claimed ? '已扣本金 ' : '商品本金 ') +
              money(row.actual ?? row.principal) +
              (row.buffer == null
                ? ''
                : row.actual == null
                  ? ' · 预留 ' + money(row.buffer)
                  : ' · 入卡 ' + money(row.topup) + ' · 卡费 ' + money(row.cardFee))),
      ),
      ...(row.maximumCharge == null
        ? []
        : [
            node(
              'p',
              '浮动上限 ' +
                money(row.maximumCharge) +
                (row.state === 'unused'
                  ? row.currentCharge == null
                    ? ' · 地区或商品暂停供应'
                    : row.currentCharge > row.maximumCharge
                      ? ' · 现价 ' + money(row.currentCharge) + ' 超限'
                      : ' · 现价 ' + money(row.currentCharge)
                  : row.actual != null && row.actual !== row.principal
                    ? ' · 原报价 ' + money(row.principal)
                    : ''),
            ),
          ]),
      node('p', orders ? '订单 ' + row.orderId : '批次 ' + row.batch),
      node(
        'p',
        (orders ? '兑换时间 ' : '到期时间 ') +
          new Date(orders ? row.claimed : row.expires).toLocaleString('zh-CN', {
            timeZone: 'Asia/Shanghai',
            hour12: false,
          }),
      ),
    )
    const state = cardState(row)
    if (row.state === 'unused' && row.lastFailure && state !== 'paused') {
      const hint = issueHint[row.lastFailure] || '请到主站核对支付条件'
      left.append(node('p', '上次支付失败 · ' + hint + '。条件恢复后可用原码重试。', 'issue-hint'))
    }
    buttons.append(node('span', statusText[state] || '待核对', 'status ' + state))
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
    '已用 ' +
    money(who.used) +
    ' / ' +
    money(who.daily) +
    (who.scopes.includes('cdk:issue') ? '' : ' · 仅查询')
  if (!who.scopes.includes('cdk:read')) throw Error('请为密钥开启 cdk:read 权限')
  $('remaining').textContent = money(Math.max(0, who.daily - who.used))
  $('used').value = who.daily > 0 ? (100 * who.used) / who.daily : 0
  plans = await api('plans')
  const brands = Array.from(new Set(plans.map((p) => p.brand)))
  $('varieties').textContent = plans.length + ' 个'
  $('groups').textContent = brands.length + ' 个商品分类'
  const previous = $('brand').value
  $('brand').replaceChildren(...brands.map((b) => new Option(b, b)))
  if (brands.includes(previous)) $('brand').value = previous
  fill(false)
  await historyRows()
}

const inflight = () => 'nova.redeem.request.' + profile.appId
function pendingRequest() {
  let saved
  try {
    saved = JSON.parse(sessionStorage.getItem(inflight()) || 'null')
  } catch {
    throw Error('浏览器暂存记录不可用，请先在主站核对发码记录。')
  }
  if (saved && (!saved.body || typeof saved.id !== 'string'))
    throw Error('请求信息不完整，请先核对主站发码记录。')
  return saved
}
async function lookupBatch(id) {
  $('lookup').open = true
  $('request').value = id
  const status = $('lookupStatus')
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
    status.textContent = '请填写 36 位发码请求编号，包含四个短横线。'
    return
  }
  status.textContent = '正在核对原批次…'
  $('request').readOnly = true
  $('checkBatch').disabled = true
  try {
    const b = await api('batch', { request: id })
    if (b.request !== id || !Number.isSafeInteger(b.total)) throw Error('批次回执异常，请在主站核对。')
    status.textContent =
      '已发码 · ' +
      b.brand +
      ' ' +
      b.title +
      ' · ' +
      b.count +
      ' 张，现有 ' +
      b.available +
      ' 张未使用。' +
      (b.principal == null ? '预付款 ' : '服务费合计 ') +
      money(b.total) +
      '。批次 ' +
      b.id +
      '。如未保存卡密，请到主站按批次导出。'
    if (pendingRequest()?.id === id) {
      sessionStorage.removeItem(inflight())
      $('uncertain').hidden = true
      $('ok').checked = false
      cost()
    }
  } catch (e) {
    if (profile)
      status.textContent =
        e.status === 404
          ? '当前密钥下暂未查到这笔请求。若刚发生断网，请稍后再查。重试请沿用原参数。'
          : e.message
  } finally {
    $('request').readOnly = false
    $('checkBatch').disabled = false
  }
}
$('lookupForm').onsubmit = (event) => {
  event.preventDefault()
  void run(() => lookupBatch($('request').value.trim()))
}
$('request').oninput = () => {
  $('lookupStatus').textContent = '只查批次和费用，不重新发码或扣款。'
}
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
  signTimer = setTimeout(
    () => {
      clear()
      error('本次登录已到期，请重新登录。')
    },
    Math.min(1800, info.expiresIn ?? 1800) * 1000,
  )
  await load()
  const pending = pendingRequest()
  if (pending) {
    const { id, body } = pending
    const p = plans.find((x) => x.plan === body.plan)
    if (p) {
      $('brand').value = p.brand
      fill()
      for (const k of ['plan', 'count', 'days', 'prefix']) $(k).value = body[k]
      fillRegions(body.paymentCountry || '')
    }
    uncertain(id)
    await lookupBatch(id)
  }
}
function uncertain(id) {
  $('lookup').open = true
  $('request').value = id
  $('lookupStatus').textContent = '请先核对以下请求。查询不会重复发码。'
  $('uncertain').hidden = false
  $('uncertain').textContent = '请求 ' + id + ' 尚未核对。请先查询批次。以原参数提交会重用此请求。'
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
$('plan').onchange = () => fillRegions()
for (const id of ['country', 'billing', 'count', 'prefix', 'days'])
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
    cost()
    if (!p || $('submit').disabled) return
    const body = {
      plan: p.plan,
      revision: p.revision,
      ...(p.paymentCountry ? { paymentCountry: p.paymentCountry } : {}),
      count: Number($('count').value),
      days: Number($('days').value),
      prefix: $('prefix').value.toUpperCase(),
      fundingConfirmed: true,
      ...(p.cardBudget?.quote ? { cardQuote: p.cardBudget.quote } : {}),
      ...(floating(p) ? { maximumCharge: p.cardBudget.maximumCharge } : {}),
    }
    const pending = pendingRequest()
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
    const key = inflight()
    sessionStorage.setItem(key, JSON.stringify({ id, body }))
    $('submit').disabled = true
    try {
      current = await api('issue', body, id)
      sessionStorage.removeItem(key)
      $('uncertain').hidden = true
      $('batch').textContent =
        current.brand +
        ' ' +
        current.title +
        (current.countryName ? ' · ' + regionText(current) : '') +
        ' · ' +
        current.id +
        ' · 未使用 ' +
        current.codes.length +
        ' 张 · 已收服务费 ' +
        money(current.total) +
        ' · 请求编号 ' +
        id
      $('request').value = id
      $('lookupStatus').textContent = '本次发码完成。可用请求编号核对批次与费用。'
      $('copy').disabled = !current.codes.length
      $('copy').textContent = '复制卡密'
      $('raw').value = current.codes.map((c) => c.code).join('\r\n')
      $('save').disabled = !current.codes.length
      $('result').showModal()
    } catch (err) {
      if (!profile) throw err
      if (err.definitive && pending?.id !== id) {
        sessionStorage.removeItem(key)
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
$('copy').onclick = async () => {
  if (!current?.codes.length) return
  try {
    await navigator.clipboard.writeText($('raw').value)
    $('copy').textContent = '已复制'
  } catch {
    $('raw').select()
    $('copy').textContent = '请手动复制'
  }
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
