import { expect, test } from 'vite-plus/test'

import { redactSecrets, truncate } from '../server/core/redact.ts'

// GitHub push protection（secrets scanning）に弾かれないよう、
// マスキング対象のダミー値は実行時に組み立ててから検証する。
function fake(...parts: string[]) {
  return parts.join('')
}

test('sk- 形式の API key をマスク', () => {
  expect(redactSecrets(fake('key=sk-', 'abc123456789ABCDEFGHIJKLMNOP'))).toBe('key=[REDACTED]')
})

test('Anthropic 形式の API key をマスク', () => {
  expect(redactSecrets(fake('sk-ant-api03-', 'abcdefghijklmnopqrst'))).toBe('[REDACTED]')
})

test('GitHub token をマスク', () => {
  expect(redactSecrets(fake('ghp_', 'abcdefghijklmnopqrstuvwx'))).toBe('[REDACTED]')
  expect(redactSecrets(fake('github_pat_11', 'ABCDEFGHIJKLmnopqrstuvwxyz'))).toBe('[REDACTED]')
})

test('GitHub の gh* 系 token をマスク', () => {
  for (const prefix of ['gho_', 'ghu_', 'ghs_', 'ghr_']) {
    expect(redactSecrets(fake(prefix, 'abcdefghijklmnopqrstuvwx'))).toBe('[REDACTED]')
  }
})

test('AWS access key id をマスク', () => {
  expect(redactSecrets(fake('AKIA', 'IOSFODNN7EXAMPLE'))).toBe('[REDACTED]')
  expect(redactSecrets(fake('ASIA', 'IOSFODNN7EXAMPLE'))).toBe('[REDACTED]')
})

test('PEM private key ブロックを丸ごとマスク', () => {
  expect(
    redactSecrets(
      `before ${fake(
        // BEGIN/END ヘッダーを完全形で書くと gitleaks の private-key 検出に引っかかるため、
        // 他の fixture と同じく実行時に組み立てる。
        '-----BEGIN ',
        'PRIVATE KEY-----\n',
        'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n',
        '-----END ',
        'PRIVATE KEY-----',
      )} after`,
    ),
  ).toBe('before [REDACTED] after')
})

test('Discord webhook URL をマスク', () => {
  expect(
    redactSecrets(
      `post ${fake(
        'https://discord.com/api/webhooks/123456789012345678/',
        'abcdefghijklmnopqrstuvwx-abcdefghijklmnopqrstuvwx',
      )} now`,
    ),
  ).toBe('post [REDACTED] now')
})

test('Slack token をマスク', () => {
  expect(redactSecrets(fake('xoxb-123456789012-', 'abcdefghijklmnop'))).toBe('[REDACTED]')
})

test('JWT をマスク', () => {
  expect(
    redactSecrets(
      `Bearer authorization: ${fake(
        'eyJhbGciOiJIUzI1NiJ9',
        '.eyJzdWIiOiIxMjM0NTY3ODkwIn0',
        '.',
        'abcdefghijklmnopqrstuvwxyz12',
      )} end`,
    ),
  ).toBe('Bearer authorization: [REDACTED] end')
})

test('token=... 形式の代入をマスク', () => {
  expect(redactSecrets('token=supersecretvalue123')).toBe('token=[REDACTED]')
  expect(redactSecrets('api_key: "another-secret-value"')).toBe('api_key: "[REDACTED]"')
})

test('password=... 形式をマスク', () => {
  expect(redactSecrets('PASSWORD=hunter2hunter2')).toBe('PASSWORD=[REDACTED]')
})

test('URL userinfo をマスク', () => {
  expect(redactSecrets('https://user:pass@example.com/repo')).toBe(
    'https://[REDACTED]@example.com/repo',
  )
})

test('秘密に聞こえない本文はそのまま', () => {
  const normal = 'npm test を実行してテストが通ったことを確認した'
  expect(redactSecrets(normal)).toBe(normal)
})

test('16文字未満の sk- 断片は誤検知しない', () => {
  expect(redactSecrets('sk-short')).toBe('sk-short')
})

test('maxLength 以下はそのまま', () => {
  expect(truncate('abc', 5)).toBe('abc')
})

test('超過分は … で置換', () => {
  expect(truncate('abcdef', 4)).toBe('abc…')
})
