// Only the disposable intake process preloads this fault. The handler calls
// res.json after COMMIT, before any response bytes reach the provider.
import express from 'express'
const send = express.response.json
express.response.json = function (body) {
  if (body?.receiptId && this.req.get('x-test-interrupt') === 'after-commit')
    process.exit(86)
  return send.call(this, body)
}
