// 名前や形で秘密と分かる値を伏せる。環境変数の秘密と違い、値そのものを知らなくても伏せられる。
// Paseo の plugin と Araya 本体が、画面へ出す文に同じ規則を使うために共有する

export const REDACTED = '[REDACTED]'

// 引用符の無い、これより短い値は、普通の語や数と区別できないので伏せない
const MIN_BARE_VALUE_CHARS = 6

const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g
// URL の <userinfo>@。最後の @ までを伏せ、接続先は残す
const URL_USERINFO = /\/\/[^\s/?#"'`<>\\\u0080-\uffff]+@/g
// URL の path に入る秘密。前半（どの webhook か）は残す
const WEBHOOK_URL =
  /(\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/|\bhooks\.slack\.com\/[a-z]+\/)[\w/-]+/g
// Cookie は 1 行に複数の値が並ぶので、行の終わりか引用符まで伏せる
const COOKIE_HEADER = /(?<![\w-])((?:set-)?cookie:[ \t]*)[^\s"'\\=:;]{1,256}=[^\r\n"'\\]*/gi

// 名前が無くても、形だけで秘密と分かる値
const TOKENS = [
  // OpenAI / Anthropic
  /(?<![A-Za-z0-9])sk-[\w-]{16,}/g,
  // GitHub
  /(?<![A-Za-z0-9])gh[oprsu]_[\w.-]{20,}/g,
  /(?<![A-Za-z0-9])github_pat_\w{20,}/g,
  // Slack
  /(?<![A-Za-z0-9])xox[abeprs]-[A-Za-z0-9-]{10,}/g,
  // Discord の bot
  /(?<![A-Za-z0-9])[MNO][\w-]{22,27}\.[\w-]{6}\.[\w-]{27,}/g,
  // 1Password の service account
  /(?<![A-Za-z0-9])ops_eyJ[\w+/=-]{20,}/g,
  // AWS の access key ID
  /(?<![A-Za-z0-9])A(?:KIA|SIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
  // Google
  /(?<![A-Za-z0-9])AIza[\w-]{30,}/g,
  // npm / Hugging Face
  /(?<![A-Za-z0-9])(?:npm|hf)_[A-Za-z0-9]{30,}/g,
  // JWT。先頭の長さを区切り、「.」の無い長い文字列で開始位置ごとに末尾まで読み直さない
  /(?<![A-Za-z0-9])eyJ[\w-]{8,1024}\.[\w-]{8,}\.[\w-]{8,}/g,
  // 名前の無い Bearer token。空白の数を区切り、長い空白の位置ごとに先頭まで読み直さない
  /(?<=\bBearer[ \t]{1,8})[\w.~+/=-]{16,}/gi,
] as const

// 秘密を示す語。tokens（数）や tokenizer のように、小文字が続く別の語は含めない
const SECRET_WORD =
  /(?:token|password|passwd|passphrase|secrets?|credentials?|authorization|cookie|(?:api|access|private)[_-]?keys?)(?![a-z])/
// 秘密そのものではなく、置き場所・種類・数を表す名前
const SECRET_ATTRIBUTE =
  /[_-](?:file|path|dir|stdin|name|type|url|uri|endpoint|count|limit|budget|usage)$/

// 名前（引用符で囲んだ JSON の key も含む）と、値の手前まで。空白だけの区切りは CLI の「--token <値>」
const NAMED_VALUE =
  /(?<![\w-])([\w-]{3,128})(?:\\*["'`])?([ \t]*(?:!==?|={1,3}|:=?)(?!>)[ \t]*|[ \t]+)/g
const OPENING_QUOTE = /\\*["'`]/y
const AUTH_SCHEME = /(?:basic|bearer|digest|token)[ \t]+/iy
// 秘密の値は ASCII なので、日本語の説明文は値とみなさない
const BARE_VALUE = /[^\s"'`\\\u0080-\uffff]+/y
const TRAILING_PUNCTUATION = '.,;)]}'
// 「token: string」「token = process.env.NAME」「secret = read(name)」のような、値ではないコード
const CODE_REFERENCE =
  /^(?:(?:string|number|boolean|object|unknown|undefined|required|optional|basic|bearer|digest)(?![\w-])|[A-Za-z_$]+(?:\??\.[A-Za-z_$]+)+(?![\w.-])|[A-Za-z_$]{3,}\()/i

function isSecretName(name: string) {
  const words = name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase()

  return SECRET_WORD.test(words) && !SECRET_ATTRIBUTE.test(words)
}

function matchAt(pattern: RegExp, text: string, position: number) {
  pattern.lastIndex = position
  return pattern.exec(text)?.[0] ?? ''
}

// 開きと同じ深さの閉じ引用符の位置。JSON の中の JSON では、引用符の前の \ の数が深さを表す
function closingQuoteAt(text: string, from: number, quote: string) {
  const mark = quote.slice(-1)

  for (let at = text.indexOf(mark, from); at !== -1; at = text.indexOf(mark, at + 1)) {
    let slashes = 0

    while (at - slashes > from && text[at - slashes - 1] === '\\') {
      slashes += 1
    }

    if (slashes % (2 * quote.length) === quote.length - 1) {
      return at - (quote.length - 1)
    }
  }

  return -1
}

function quotedValueEnd(text: string, from: number, quote: string) {
  const closing = closingQuoteAt(text, from, quote)

  if (closing !== -1 && !text.slice(from, closing).includes('\n')) {
    return closing
  }

  const lineEnd = text.indexOf('\n', from)

  return lineEnd === -1 ? text.length : lineEnd
}

function bareValueEnd(text: string, from: number) {
  const start = text.startsWith(REDACTED, from) ? from + REDACTED.length : from
  let end = from + matchAt(BARE_VALUE, text, from).length

  while (end > start && TRAILING_PUNCTUATION.includes(text.charAt(end - 1))) {
    end -= 1
  }

  return end
}

// 秘密の名前に続く値の範囲。値でなければ null
function secretValueRange(text: string, position: number, separator: string) {
  const quote = matchAt(OPENING_QUOTE, text, position)
  const opened = position + quote.length
  // 認証の方式（Basic など）は、原因を調べる手がかりになるので残す
  const start = opened + matchAt(AUTH_SCHEME, text, opened).length

  if (quote !== '') {
    const end = quotedValueEnd(text, start, quote)

    return end > start ? { start, end } : null
  }

  // 「token === expected」のように比べる相手は、引用符が無ければ変数
  if (/[!=]=/.test(separator)) {
    return null
  }

  const end = bareValueEnd(text, start)
  const value = text.slice(start, end)

  if (
    value.length < MIN_BARE_VALUE_CHARS ||
    // 「--token --verbose」の --verbose は、値ではなく次の引数
    (separator.trim() === '' && value.startsWith('-')) ||
    (/[ \t]$/.test(separator) && CODE_REFERENCE.test(value))
  ) {
    return null
  }

  return { start, end }
}

function redactNamedValues(text: string) {
  let output = ''
  let copied = 0

  for (const match of text.matchAll(NAMED_VALUE)) {
    const [matched, name = '', separator = ''] = match

    if (
      match.index < copied ||
      !isSecretName(name) ||
      (separator.trim() === '' && !name.startsWith('-'))
    ) {
      continue
    }

    const range = secretValueRange(text, match.index + matched.length, separator)

    if (range !== null) {
      output += `${text.slice(copied, range.start)}${REDACTED}`
      copied = range.end
    }
  }

  return `${output}${text.slice(copied)}`
}

// 文に含まれる秘密を伏せる。長い tool の出力にも使うので、処理時間は長さに比例させる
export function redactSecrets(text: string) {
  return TOKENS.reduce(
    (result, pattern) => {
      return result.replace(pattern, REDACTED)
    },
    redactNamedValues(
      text
        .replace(PRIVATE_KEY, REDACTED)
        .replace(URL_USERINFO, `//${REDACTED}@`)
        .replace(WEBHOOK_URL, `$1${REDACTED}`)
        .replace(COOKIE_HEADER, `$1${REDACTED}`),
    ),
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mapRecord(
  record: Record<string, unknown>,
  transform: (value: unknown, name: string) => unknown,
) {
  return Object.fromEntries(
    Object.entries(record).map(([name, value]) => {
      return [redactSecrets(name), transform(value, name)]
    }),
  )
}

// 配列の値の名前は、['--token', '<値>'] のように直前にある CLI の引数から分かる
function mapItems(items: readonly unknown[], transform: (value: unknown, name: string) => unknown) {
  return items.map((value, index) => {
    const previous = items[index - 1]
    const isNamed =
      typeof previous === 'string' &&
      previous.startsWith('-') &&
      !(typeof value === 'string' && value.startsWith('-'))

    return transform(value, isNamed ? previous : '')
  })
}

// 秘密の名前の下にある文字列と数を、長さや形によらずすべて伏せる
function hideValue(value: unknown) {
  if (typeof value === 'number' || (typeof value === 'string' && value !== '')) {
    return REDACTED
  }

  if (Array.isArray(value)) {
    return mapItems(value, hideValue)
  }

  return isRecord(value) ? mapRecord(value, hideValue) : value
}

function redactNamedValue(value: unknown, name: string) {
  if (isSecretName(name)) {
    return hideValue(value)
  }

  if (typeof value === 'string') {
    return redactSecrets(value)
  }

  if (Array.isArray(value)) {
    return mapItems(value, redactNamedValue)
  }

  return isRecord(value) ? mapRecord(value, redactNamedValue) : value
}

// tool の引数のような構造のある値から、秘密を伏せる。名前は key から分かるので、文にしてから伏せるより確実
export function redactSecretValue<T>(value: T): T
export function redactSecretValue(value: unknown): unknown {
  return redactNamedValue(value, '')
}
