import { useEffect, type RefObject } from 'react'

/**
 * 让辅助技术与 :user-invalid 的视觉状态保持一致。原生的 :user-invalid 不会自己同步到 ARIA：
 * 字段失效时设 aria-invalid="true" 并把错误文案（字段上 data-error 指向的元素）挂到 aria-describedby，
 * 恢复有效后撤掉。没有交互过的字段保持 aria-invalid="false"，
 * 避免 Firefox 与 Safari 把空着的必填项从一开始就报成无效
 */
export function useSyncValidationAria(formRef: RefObject<HTMLFormElement | null>): void {
  useEffect(() => {
    const form = formRef.current
    if (!form) return
    const controls = (): HTMLElement[] =>
      Array.from(form.querySelectorAll<HTMLElement>('input, select, textarea'))

    const sync = (control: HTMLElement): void => {
      const invalid = control.matches(':user-invalid')
      control.setAttribute('aria-invalid', invalid ? 'true' : 'false')
      const errorId = control.dataset.error
      if (!errorId) return
      const describedBy = (control.getAttribute('aria-describedby') ?? '')
        .split(/\s+/)
        .filter((id) => id && id !== errorId)
      // 错误文案只在显示期间才挂上去：aria-describedby 引用的文字即使隐藏也会被读出来
      if (invalid) describedBy.push(errorId)
      if (describedBy.length > 0) control.setAttribute('aria-describedby', describedBy.join(' '))
      else control.removeAttribute('aria-describedby')
    }

    controls().forEach(sync)
    const handleBlur = (event: FocusEvent): void => {
      if (event.target instanceof HTMLElement) sync(event.target)
    }
    const handleInput = (event: Event): void => {
      if (event.target instanceof HTMLElement) sync(event.target)
    }
    // invalid 不冒泡；提交失败时浏览器会对每个没通过的字段触发它，包括用户没碰过的必填项
    const handleInvalid = (event: Event): void => {
      if (event.target instanceof HTMLElement) sync(event.target)
    }
    const handleReset = (): void => {
      queueMicrotask(() => controls().forEach(sync))
    }

    form.addEventListener('blur', handleBlur, true)
    form.addEventListener('input', handleInput)
    form.addEventListener('invalid', handleInvalid, true)
    form.addEventListener('reset', handleReset, true)
    return () => {
      form.removeEventListener('blur', handleBlur, true)
      form.removeEventListener('input', handleInput)
      form.removeEventListener('invalid', handleInvalid, true)
      form.removeEventListener('reset', handleReset, true)
    }
  }, [formRef])
}
