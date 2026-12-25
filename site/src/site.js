// The page works without this file: choosing a state is CSS. The script adds the shrinking
// replay, the u8 dial, the entrance of a newly chosen state, and announcements for screen readers.

document.documentElement.classList.add('js')
const say = document.getElementById('say')
const still = matchMedia('(prefers-reduced-motion: reduce)')

for (const demo of document.querySelectorAll('.demo')) {
  const states = demo.querySelectorAll('.state')
  if (!states.length) continue
  demo.addEventListener('change', e => {
    if (!e.target.matches('[type=radio], [type=checkbox]')) return
    for (const s of states) {
      const on = getComputedStyle(s).display !== 'none'
      s.classList.toggle('on', on)
      if (on) {
        const lines = [...s.querySelectorAll('.term .l:not(.cmd)')].map(l => l.textContent.trim())
        say.textContent = lines.filter(l => /^(error\[|ok |FAIL)/.test(l)).join('. ') || lines.join('. ')
      }
    }
  })
}

// The trailer shows its still until it is started, then the browser's own controls.
{
  const video = document.querySelector('.screen video'), button = document.querySelector('.screen button')
  video.controls = false
  button.hidden = false
  button.addEventListener('click', () => { button.remove(); video.controls = true; video.focus(); video.play() })
}

// Property tests: the recorded steps of the shrinker.
{
  const box = document.querySelector('.shrink')
  const trace = JSON.parse(box.dataset.trace)
  const list = box.querySelector('ol'), slider = box.querySelector('input'), step = box.querySelector('output'), button = box.querySelector('button')
  const barWidth = v => (v.replace('-', '').length / 19).toFixed(3)
  const show = n => {
    slider.value = n
    step.textContent = n
    list.replaceChildren(...trace[n].map(v => {
      const li = document.createElement('li'), span = document.createElement('span')
      li.style.setProperty('--w', barWidth(v))
      span.textContent = v
      li.append(span)
      return li
    }))
  }
  let timer = 0
  slider.addEventListener('input', () => { clearInterval(timer); show(+slider.value) })
  button.hidden = false
  button.addEventListener('click', () => {
    clearInterval(timer)
    if (still.matches) { show(trace.length - 1); return }
    let n = 0
    show(0)
    timer = setInterval(() => { show(++n); if (n === trace.length - 1) clearInterval(timer) }, 110)
  })
  show(+slider.value)
}

// Arithmetic: 256 recorded runs of three programs.
{
  const data = JSON.parse(document.getElementById('dial-data').textContent)
  const slider = document.getElementById('level'), label = document.querySelector('.knob output')
  const cells = [...document.querySelectorAll('.results > div')]
  const show = () => {
    label.textContent = slider.value
    for (const cell of cells) {
      const v = data[cell.dataset.op][slider.value]
      cell.classList.toggle('panic', v === null)
      cell.querySelector('output').textContent = v ?? 'panic'
      cell.querySelector('p').textContent = v === null ? 'integer overflow, exit status 70' : 'exit status 0'
    }
  }
  slider.addEventListener('input', show)
  show()
}
