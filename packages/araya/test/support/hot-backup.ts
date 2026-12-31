import { DatabaseSync, backup } from 'node:sqlite'

// SQLite の backup は、ほかの接続が書き込むと最初からやり直す。既定の 100 page ずつでは、書き込みが続く
// 大きな DB を取り終えられないので、全 page を 1 回で写す
const ALL_PAGES = 2 ** 31 - 1

// 書き込み中の process を止めずに、別の接続から DB の copy を取る
export async function takeHotBackup(source: string, destination: string) {
  const connection = new DatabaseSync(source, { readOnly: true })

  try {
    await backup(connection, destination, { rate: ALL_PAGES })
  } finally {
    connection.close()
  }
}
