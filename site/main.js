// Fade sections in as they scroll into view.
const io = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (e.isIntersecting) {
        e.target.classList.add('in')
        io.unobserve(e.target)
      }
    }
  },
  { threshold: 0.12 },
)
document.querySelectorAll('.reveal').forEach((el) => io.observe(el))

// Highlight the visitor's OS (all three cards stay visible).
const ua = navigator.userAgent
const os = /Windows/.test(ua) ? 'win' : /Mac OS X|Macintosh/.test(ua) ? 'mac' : /Linux/.test(ua) && !/Android/.test(ua) ? 'linux' : null
if (os) document.querySelector(`.dl-card[data-os="${os}"]`)?.classList.add('me')

// Point download buttons at the latest release's files; fall back to the Releases page.
const ASSETS = {
  win: /-win-x64-setup\.exe$/,
  portable: /-win-x64-portable\.exe$/,
  mac: /-macos-universal\.dmg$/,
  appimage: /\.AppImage$/,
  deb: /\.deb$/,
}
fetch('https://api.github.com/repos/craig7351/policybook/releases/latest')
  .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
  .then((rel) => {
    for (const a of document.querySelectorAll('[data-asset]')) {
      const asset = rel.assets.find((x) => ASSETS[a.dataset.asset].test(x.name))
      if (asset) a.href = asset.browser_download_url
    }
    const ver = document.querySelector('.dl-note .ver')
    if (ver && rel.tag_name) ver.textContent = `　·　目前版本 ${rel.tag_name}`
  })
  .catch(() => {})

// Click a screenshot to enlarge it.
const box = document.querySelector('.lightbox')
const big = box.querySelector('img')
document.querySelectorAll('.frame img').forEach((img) =>
  img.addEventListener('click', () => {
    big.src = img.currentSrc || img.src
    big.alt = img.alt
    box.hidden = false
  }),
)
box.addEventListener('click', () => (box.hidden = true))
addEventListener('keydown', (e) => e.key === 'Escape' && (box.hidden = true))
