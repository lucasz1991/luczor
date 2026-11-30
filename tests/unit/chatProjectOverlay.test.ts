import { createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { describe, expect, it } from 'vitest'
import ChatProjectOverlay from '@/components/ChatProjectOverlay.vue'

describe('project overlay disclosures', () => {
  async function render(props: Record<string, unknown> = {}) {
    return renderToString(
      createSSRApp({
        render: () =>
          h(
            ChatProjectOverlay,
            { projectId: 'project-a', ...props },
            {
              context: () => h('p', 'Ein Projektziel'),
              checklist: () => h('button', { type: 'button' }, 'Im Planungsfenster ausarbeiten'),
            }
          ),
      })
    )
  }

  it('keeps goals available while hiding the absent checklist and starts collapsed', async () => {
    const html = await render()
    expect(html).toContain('aria-label="Projektziele und Checkliste"')
    expect(html.match(/<div[^>]*class="chat-project-overlay__content"[^>]*>/u)?.[0]).toContain('display:none;')
    expect(html).toContain('Ein Projektziel')
    expect(html).not.toContain('data-project-checklist')
    expect(html).not.toContain('Im Planungsfenster ausarbeiten')
  })

  it('opens the context while keeping the supplied checklist collapsed', async () => {
    const html = await render({
      hasChecklist: true,
      contextExpanded: true,
      checklistExpanded: false,
    })
    const panels = html.match(/<section[^>]*class="chat-project-overlay__panel"[^>]*>/gu) ?? []
    expect(panels).toHaveLength(2)
    expect(panels.find(panel => panel.includes('data-project-checklist'))).toContain('display:none;')
    expect(panels.find(panel => !panel.includes('data-project-checklist'))).not.toContain('display:none;')
    expect(html).toContain('Ein Projektziel')
    expect(html).toContain('Im Planungsfenster ausarbeiten')
  })

  it('keeps both supplied sections available when expanded without duplicating their actions', async () => {
    const html = await render({ hasChecklist: true, contextExpanded: true, checklistExpanded: true })
    expect(html.match(/class="chat-project-overlay__panel"/gu)).toHaveLength(2)
    expect(html).not.toContain('display:none')
    expect(html.match(/Im Planungsfenster ausarbeiten/g)).toHaveLength(1)
    expect(html).toContain('Ein Projektziel')
  })
})
