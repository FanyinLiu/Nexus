const { join } = require('node:path')

module.exports = async ({ packager }) => {
  const { setupScreenOcr } = await import('./setup-vendor.mjs')
  await setupScreenOcr({ verifyDir: join(packager.projectDir, 'dist', 'vendor') })
}
