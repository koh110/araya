import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'

import { mainInstructions, workerInstructions } from './host.ts'

test('agent instructions: 通常開発は自律実行し自己改善の適用のみ人間承認', () => {
  const main = mainInstructions('/home/testuser/dev')
  const worker = workerInstructions('/home/testuser/dev')

  for (const instructions of [main, worker]) {
    assert.match(instructions, /委任した範囲の通常開発（調査・編集・テスト/u)
    assert.match(instructions, /自分で判断して完了まで進めます/u)
    assert.match(instructions, /承認を取り直しません/u)
    assert.match(
      instructions,
      /自己改善は候補の実装・検証・独立評価までは進め、実際の適用ごとに利用者の承認を得ます/u,
    )
  }
})

// agent の報告規約は conversation の context ではなく code 側の instructions で固定する。
// session だけの記憶にすると restart・new conversation・child session で失われる（2026-11-26 の利用者の指摘）。
test('agent instructions: GitHub の item を報告・判断に載せるときは URL 必須、という rule が code 側にある', () => {
  const main = mainInstructions('/home/testuser/dev')
  const worker = workerInstructions('/home/testuser/dev')

  // main agent session: URL を添える rule が秘密の non-disclosure と同じ developer instructions 層に載る
  assert.match(
    main,
    /GitHub の item（issue・PR・branch・commit・Action の run\/job・issue comment）を報告や判断に載せるときは、必ず URL を添えます/u,
  )
  assert.match(main, /番号や key だけにはしません/u)
  assert.match(main, /URL 無しに結論だけ並べません/u)
  assert.ok(
    main.indexOf('必ず URL を添えます') > main.indexOf('応答や child への依頼文に書かない'),
    'URL rule は秘密を書かない rule の直後に置く（同じ「出力の扱い」の block として読める順）',
  )

  // named child session（task worker）の報告にも同じ rule を載せる
  assert.match(
    worker,
    /報告に GitHub の issue・PR・branch・commit・Action run\/job を書くときは URL を添えます/u,
  )
  assert.match(worker, /番号や key だけに出さない/u)

  // devRoot は instructions に実値で入る（cwd を model に推測させない）
  assert.match(main, /cwd \/home\/testuser\/dev/u)
  assert.match(worker, /開発 root は \/home\/testuser\/dev/u)
})

test('agent instructions: 報告では実行したコマンドと触った file を code block で出す、という rule が code 側にある', () => {
  const main = mainInstructions('/home/testuser/dev')
  const worker = workerInstructions('/home/testuser/dev')

  // main agent session: 実行コマンドと file を fenced code block で出し、抽象表現にしない rule
  assert.match(main, /実行したコマンドと触った file をコードブロックに載せます/u)
  assert.match(main, /```bash の fenced code block/u)
  assert.match(main, /「確認しました」「修正しました」だけの抽象的な説明にしません/u)
  assert.match(main, /数値は実測値のまま書きます/u)
  // コマンド全文と出力・実測値を対応する code block のペアで出す rule（2026-11-29 の利用者の指摘）
  assert.match(main, /コマンドは全文（環境変数の指定・pipe・リダイレクト・here document まで）を/u)
  assert.match(main, /その実行で得た出力・実測値はそれに対応する fenced code block に出します/u)
  assert.match(
    main,
    /コマンドを省いて結果や要約だけ並べたり、実行していないコマンドを想定として書いたりしません/u,
  )
  // 同じ「出力の扱い」block として URL rule の直後に置く
  assert.ok(
    main.indexOf('実行したコマンドと触った file をコードブロックに載せます') >
      main.indexOf('必ず URL を添えます'),
    'concrete 報告の rule は URL rule の直後に置く（報告規約を並べて読む位置）',
  )

  // named child session（task worker）の報告にも同じ rule を載せる
  assert.match(worker, /実行したコマンドと変更した file はコードブロックで出します/u)
  assert.match(worker, /数値は実測値のまま書き/u)
  assert.match(worker, /その出力・実測値は対応する fenced code block のペアで出します/u)
  assert.match(worker, /コマンドを省いた結果だけ・要約だけにはしません/u)

  // 秘密を code block にも載せない rule が両側に残っている（concrete 化で secret rule を弱めない）
  assert.match(main, /秘密の値はコードブロックにも載せません/u)
  assert.match(worker, /秘密の値はコードブロックにも載せません/u)
  assert.ok(
    main.indexOf(
      '秘密（token・password・credential file の値）は応答や child への依頼文に書かない',
    ) < main.indexOf('必ず URL を添えます'),
    'secret を出さない rule は報告規約より前にある（出力の扱いの前提）',
  )
})

test('agent instructions: 簡体字中国語・ハングルを混入させない language guard が code 側にある', () => {
  const main = mainInstructions('/home/testuser/dev')
  const worker = workerInstructions('/home/testuser/dev')

  // 中国系 model（Qwen4 等）が日本語文中に簡体字（为・变・归・报 等）やハングルを漏らす
  // 問題に対し、prompt 側で明示的に止める rule を置く（2026-12-15 の利用者の指摘）。
  assert.match(main, /日本の標準字形（常用漢字・ひらがな・カタカナ）/)
  assert.match(main, /簡体字中国語の字形/)
  assert.match(main, /ハングルを混入させません/)
  assert.match(worker, /日本の標準字形（常用漢字・ひらがな・カタカナ）/)
  assert.match(worker, /簡体字中国語の字形/)
  assert.match(worker, /ハングルを混入させません/)

  // language guard は「応答は日本語です」の直後（言語指示と同じ block として読める順）
  assert.ok(
    main.indexOf('簡体字中国語の字形') > main.indexOf('応答は日本語です'),
    '簡体字 guard は言語指示の直後に置く',
  )
})

test('agent instructions: commit/push は CI 状態を問わず本人と Dependabot の既存 PR に限る', () => {
  for (const instructions of [
    mainInstructions('/home/testuser/dev'),
    workerInstructions('/home/testuser/dev'),
  ]) {
    assert.match(instructions, /本人アカウントまたは Dependabot/u)
    assert.match(instructions, /gh pr view/u)
    assert.match(instructions, /git push/u)
    assert.doesNotMatch(instructions, /araya pr push/u)
    assert.match(instructions, /CI 状態や draft に関係なく/u)
    assert.match(instructions, /追加承認なし/u)
    assert.match(instructions, /merge・deploy.*承認/u)
  }
})

test('agent instructions: read-only の調査は確認を求めず直ちに実行する', () => {
  const main = mainInstructions('/home/testuser/dev')
  const worker = workerInstructions('/home/testuser/dev')

  for (const instructions of [main, worker]) {
    assert.match(instructions, /read-only の調査/u)
    assert.match(instructions, /確認を求めず直ちに実行します/u)
    assert.match(instructions, /許可を取り直したり/u)
    assert.match(instructions, /read-only であることだけを理由に保留したりしません/u)
  }
})
