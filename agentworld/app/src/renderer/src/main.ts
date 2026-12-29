interface AwApi {
  vmConsoleUrl(): Promise<string>
  gatewayUrl(): Promise<string>
  health(): Promise<{ gateway: boolean }>
}

declare global {
  interface Window {
    aw: AwApi
  }
}

const tabs = document.querySelectorAll<HTMLButtonElement>('.tab')
const statusEl = document.getElementById('status')!
const vmUrlInput = document.getElementById('vmUrl') as HTMLInputElement
const vmFrame = document.getElementById('vmFrame') as HTMLIFrameElement
const connectBtn = document.getElementById('connect')!

tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    tabs.forEach((t) => t.classList.toggle('active', t === tab))
    document.querySelectorAll<HTMLElement>('.panel').forEach((p) => {
      p.classList.toggle('active', p.id === `panel-${tab.dataset.panel}`)
    })
  })
})

connectBtn.addEventListener('click', () => {
  if (vmUrlInput.value) vmFrame.src = vmUrlInput.value
})

async function boot(): Promise<void> {
  vmUrlInput.value = await window.aw.vmConsoleUrl()
  const { gateway } = await window.aw.health()
  statusEl.textContent = gateway ? '模型网关 已连接' : '模型网关 未连接'
  statusEl.className = gateway ? 'status ok' : 'status bad'
}

void boot()
