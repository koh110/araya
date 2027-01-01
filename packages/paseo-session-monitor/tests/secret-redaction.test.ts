import { expect, test } from 'vite-plus/test'

import { redactSecrets, redactSecretValue } from '@araya/shared/redaction'

// GitHub push protection に弾かれないよう、秘密に見える値は実行時に組み立てる
function fake(...parts: string[]) {
  return parts.join('')
}

const VALUE = fake('Zq7', 'fakeValue', '91xK')
const LONG_VALUE = fake('Zq7fakeValue', '91xKLm20', 'PqRs55TuVw88', 'XyZa')

test('名前で秘密と分かる値は、書き方が違っても伏せる', () => {
  const cases: Record<string, [string, string]> = {
    'JSON の key': [`{"token": "${VALUE}", "page": 2}`, '{"token": "[REDACTED]", "page": 2}'],
    'JSON の key（空白なし）': [`{"access_token":"${VALUE}"}`, '{"access_token":"[REDACTED]"}'],
    'JSON の中の JSON': [
      JSON.stringify({ body: JSON.stringify({ token: VALUE, page: 2 }) }),
      JSON.stringify({ body: JSON.stringify({ token: '[REDACTED]', page: 2 }) }),
    ],
    引用符で囲んだ代入: [
      `export TOKEN="${VALUE}" && npm test`,
      'export TOKEN="[REDACTED]" && npm test',
    ],
    空白を含む値: [`PASSWORD="${VALUE} 2 つ目" npm test`, 'PASSWORD="[REDACTED]" npm test'],
    値の中の引用符: [
      `{"password":"${VALUE}\\"${VALUE}","page":2}`,
      '{"password":"[REDACTED]","page":2}',
    ],
    閉じる引用符が無い値: [`TOKEN="${VALUE} 続き\n次の行`, 'TOKEN="[REDACTED]\n次の行'],
    ハイフンを含む名前: [`x-api-key: ${VALUE}`, 'x-api-key: [REDACTED]'],
    'ハイフンを含む JSON の key': [`{"x-api-key":"${VALUE}"}`, '{"x-api-key":"[REDACTED]"}'],
    別の名前に続く代入: [`env: SERVICE_TOKEN=${VALUE} run`, 'env: SERVICE_TOKEN=[REDACTED] run'],
    'CLI の引数': [`tool --token ${VALUE} --page 2`, 'tool --token [REDACTED] --page 2'],
    '引用符で囲んだ CLI の引数': [
      `tool --db-password '${VALUE}' --page 2`,
      "tool --db-password '[REDACTED]' --page 2",
    ],
    '= でつないだ CLI の引数': [`tool --api-key=${VALUE} run`, 'tool --api-key=[REDACTED] run'],
  }

  for (const [label, [text, expected]] of Object.entries(cases)) {
    expect(redactSecrets(text), label).toBe(expected)
  }
})

test('認証 header の値は、方式の名前を残して伏せる', () => {
  const header = 'Authorization'

  for (const scheme of ['Basic', 'Bearer', 'token']) {
    expect(redactSecrets(`curl -H "${header}: ${scheme} ${VALUE}" https://example.com`)).toBe(
      `curl -H "${header}: ${scheme} [REDACTED]" https://example.com`,
    )
  }
  expect(redactSecrets(`${header}: ${LONG_VALUE}`)).toBe(`${header}: [REDACTED]`)
  expect(redactSecrets(JSON.stringify({ [header]: `Basic ${VALUE}` }))).toBe(
    JSON.stringify({ [header]: 'Basic [REDACTED]' }),
  )
  expect(redactSecrets(`Cookie: session=${VALUE}; theme=dark\nHost: example.com`)).toBe(
    'Cookie: [REDACTED]\nHost: example.com',
  )
})

test('名前が無くても、形で分かる token は伏せる', () => {
  const tokens = {
    'GitHub OAuth': fake('gh', 'o_', LONG_VALUE),
    'GitHub user-to-server': fake('gh', 'u_', LONG_VALUE),
    'GitHub App': fake('gh', 's_', LONG_VALUE),
    'GitHub refresh': fake('gh', 'r_', LONG_VALUE),
    'AWS access key': fake('AK', 'IA', 'ZQ7FAKEVALUE91XK'),
    '1Password service account': fake('ops', '_eyJ', LONG_VALUE),
    npm: fake('npm', '_', LONG_VALUE),
    'Hugging Face': fake('h', 'f_', LONG_VALUE),
    Google: fake('AI', 'za', LONG_VALUE.slice(0, 35)),
    Discord: fake('MTk', 'fakeValue91xKLm20PqRs5', '.', 'Zq7fak', '.', LONG_VALUE),
    JWT: fake('eyJ', LONG_VALUE, '.eyJ', LONG_VALUE, '.', LONG_VALUE),
  }

  for (const [label, token] of Object.entries(tokens)) {
    expect(redactSecrets(`前 ${token} 後`), label).toBe('前 [REDACTED] 後')
  }
})

test('URL に入った秘密は、接続先を残して伏せる', () => {
  expect(redactSecrets(`https://user:${VALUE}@1@example.com/repo`)).toBe(
    'https://[REDACTED]@example.com/repo',
  )
  expect(redactSecrets(`https://discord.com/api/webhooks/123/${LONG_VALUE}?wait=1`)).toBe(
    'https://discord.com/api/webhooks/123/[REDACTED]?wait=1',
  )
  const plain = '{"url":"https://example.com","mail":"user@example.com"}'
  expect(redactSecrets(plain)).toBe(plain)
})

test('秘密鍵は本文ごと伏せ、途中で切れていても残さない', () => {
  const begin = fake('-----BEGIN ', 'OPENSSH PRIVATE KEY-----')
  const end = fake('-----END ', 'OPENSSH PRIVATE KEY-----')
  const body = `${LONG_VALUE}\n${LONG_VALUE}==`

  expect(redactSecrets(`前\n${begin}\n${body}\n${end}\n後`)).toBe('前\n[REDACTED]\n後')
  expect(redactSecrets(`${begin}\n${body}`)).toBe('[REDACTED]')
  expect(redactSecrets(JSON.stringify({ key: `${begin}\n${body}\n${end}\n`, page: 2 }))).toBe(
    JSON.stringify({ key: '[REDACTED]\n', page: 2 }),
  )
})

test('秘密でない文は変えない', () => {
  for (const text of [
    'token を更新し、secret の保存先を見直した',
    'if (token === expected) return',
    '{"totalTokens": 1234567, "cacheReadTokens":2345678}',
    'tool --token-file ./config/token.txt',
    '--password-stdin を付けて実行する',
    'npm_config_registry と npm_package_version を確認した',
    'risk-assessment-for-the-next-release',
    fake('-----BEGIN ', 'PUBLIC KEY-----'),
    'https://github.com/koh110/araya/issues/91',
    'token: 期限が切れたら再発行する',
    '--token オプションを付けて実行する',
    'tokens: 123456/200000',
    'MAX_TOKENS=128000',
    'type Options = { token: string; apiKey?: string }',
    'const token = process.env.SERVICE_TOKEN',
    'const secret = await readSecret(name)',
    'token: z.string().min(1),',
    '{"a":{"token": null}}',
  ]) {
    expect(redactSecrets(text)).toBe(text)
  }
})

test('code の参照は残し、同じ書き方でも値そのものは伏せる', () => {
  expect(redactSecrets(`password: ${VALUE}`)).toBe('password: [REDACTED]')
  expect(redactSecrets('password: 12345678')).toBe('password: [REDACTED]')
  expect(redactSecrets(`const token = "${VALUE}"`)).toBe('const token = "[REDACTED]"')
  expect(redactSecrets(`token: abc.${VALUE}`)).toBe('token: [REDACTED]')
  expect(redactSecrets('TOKEN=process.env.NAME')).toBe('TOKEN=[REDACTED]')
  expect(redactSecrets(`{token: ${VALUE}}`)).toBe('{token: [REDACTED]}')
})

test('伏せた文をもう一度通しても変わらない', () => {
  const redacted = redactSecrets(
    [
      `{"token":"${VALUE}"}`,
      `TOKEN=${VALUE}`,
      `tool --token ${VALUE}`,
      `${'Authorization'}: Basic ${VALUE}`,
      `${'Authorization'}: Bearer ${VALUE}`,
      `Cookie: ***`,
      `{token: ${VALUE}}`,
      `https://user:${VALUE}@example.com/repo`,
    ].join('\n'),
  )

  expect(redacted).not.toContain(VALUE)
  expect(redactSecrets(redacted)).toBe(redacted)
})

test('引数の object は、key の名前が秘密を示す値を長さによらず伏せる', () => {
  expect(
    redactSecretValue({
      command: `deploy --token ${VALUE}`,
      env: { SERVICE_TOKEN: VALUE, PORT: '8080' },
      headers: { Authorization: `Basic ${VALUE}`, 'x-api-key': VALUE, Accept: 'text/html' },
      password: 'abc',
      pin: { password: 1234 },
      credentials: [{ secret: { current: VALUE, version: 3 } }],
      args: ['login', '--password', VALUE, '--verbose'],
      maxTokens: 128_000,
      dryRun: true,
      note: null,
    }),
  ).toEqual({
    command: 'deploy --token [REDACTED]',
    env: { SERVICE_TOKEN: '[REDACTED]', PORT: '8080' },
    headers: { Authorization: '[REDACTED]', 'x-api-key': '[REDACTED]', Accept: 'text/html' },
    password: '[REDACTED]',
    pin: { password: '[REDACTED]' },
    credentials: [{ secret: { current: '[REDACTED]', version: '[REDACTED]' } }],
    args: ['login', '--password', '[REDACTED]', '--verbose'],
    maxTokens: 128_000,
    dryRun: true,
    note: null,
  })
  expect(redactSecretValue(`TOKEN=${VALUE}`)).toBe('TOKEN=[REDACTED]')
  expect(redactSecretValue(undefined)).toBe(undefined)
})

test('引数の object の key に入った秘密も伏せる', () => {
  expect(
    redactSecretValue({
      [fake('gh', 'o_', LONG_VALUE)]: 1,
      options: { [`--token=${VALUE}`]: true },
      hosts: [{ [`https://user:${VALUE}@example.com/repo`]: 'main' }],
    }),
  ).toEqual({
    '[REDACTED]': 1,
    options: { '--token=[REDACTED]': true },
    hosts: [{ 'https://[REDACTED]@example.com/repo': 'main' }],
  })
})

test('長い出力でも、伏せる処理の時間は長さに比例する', () => {
  const size = 200_000
  const start = performance.now()
  function elapsed() {
    for (const unit of [
      'a',
      'token',
      'token=',
      'token="',
      'token ',
      '--token ',
      'cookie:',
      'eyJ',
      'eyJaaaaaaaa.',
      'eyJ-',
      'eyJaaaaaaaa.-',
      'token:a.',
      'token:}',
      'token=1',
      'Bearer ',
      'sk-',
      '//a',
      '\\"token\\":',
      fake('-----BEGIN ', 'PRIVATE KEY-----'),
      '-----BEGIN A',
    ]) {
      redactSecrets(unit.repeat(Math.ceil(size / unit.length)))
    }
    redactSecrets(`token${' '.repeat(size)}`)
    redactSecrets(`authorization:${' '.repeat(size)}`)

    return performance.now() - start
  }

  // 長さの 2 乗に比例する処理なら、この長さでは分単位になる
  expect(elapsed()).toBeLessThan(5_000)
})
