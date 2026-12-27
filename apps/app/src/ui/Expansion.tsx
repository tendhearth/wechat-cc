import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Animated, Easing, View } from 'react-native'
import { useMotionEnabled } from './motion'

/** Mount lazily; optionally retain stateful editors after closing, while immediately hiding their controls. */
export function Expansion({ open, children, onClosed, onOpened, keepMounted = false }: { open: boolean; children: ReactNode; onClosed?: () => void; onOpened?: () => void; keepMounted?: boolean }) {
  const enabled = useMotionEnabled()
  const [rendered, setRendered] = useState(open)
  const [measured, setMeasured] = useState(0)
  const height = useRef(new Animated.Value(0)).current
  const opacity = useRef(new Animated.Value(open ? 1 : 0)).current
  const isOpen = useRef(open)
  const pendingClose = useRef(false)
  const generation = useRef(0)
  const onClosedRef = useRef(onClosed)
  onClosedRef.current = onClosed
  const initialOpen = useRef(open)
  const interacted = useRef(false)
  if (initialOpen.current !== open) interacted.current = true
  if (isOpen.current && !open) pendingClose.current = true
  if (open) pendingClose.current = false
  isOpen.current = open
  useEffect(() => {
    const current = ++generation.current
    const finishClose = () => {
      if (current !== generation.current || isOpen.current) return
      if (!keepMounted) setRendered(false)
      if (pendingClose.current) { pendingClose.current = false; onClosedRef.current?.() }
    }
    if (open) setRendered(true)
    height.stopAnimation(); opacity.stopAnimation()
    if (!enabled || !interacted.current) {
      height.setValue(open ? measured : 0); opacity.setValue(open ? 1 : 0)
      if (!open) finishClose()
      return
    }
    const animation = Animated.parallel([
      Animated.timing(height, { toValue: open ? measured : 0, duration: 210, easing: Easing.out(Easing.ease), useNativeDriver: false }),
      Animated.timing(opacity, { toValue: open ? 1 : 0, duration: 210, easing: Easing.out(Easing.ease), useNativeDriver: false }),
    ])
    animation.start(({ finished }) => { if (finished) finishClose() })
    return () => { generation.current += 1; animation.stop() }
  }, [open, enabled, measured, height, opacity, keepMounted])
  const visibleHeight = useRef(0)
  const contentHeight = useRef(0)
  const notified = useRef(false)
  if (!open) {
    notified.current = false
    visibleHeight.current = 0
  }
  const notifyWhenVisible = () => {
    // The inner view is measured before the animated wrapper grows. Wait for
    // the wrapper's native layout as well, including when motion is disabled.
    if (open && onOpened && !notified.current && contentHeight.current > 0 &&
        visibleHeight.current >= contentHeight.current - 0.5) {
      notified.current = true
      onOpened()
    }
  }
  if (!rendered) return null
  return <Animated.View pointerEvents={open ? 'auto' : 'none'} accessibilityElementsHidden={!open} importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}
    onLayout={onOpened ? e => {
      visibleHeight.current = e.nativeEvent.layout.height
      notifyWhenVisible()
    } : undefined} style={{ overflow: 'hidden', height: enabled && interacted.current ? height : open ? undefined : 0, opacity }}>
    <View style={enabled && interacted.current ? { position: 'absolute', top: 0, left: 0, right: 0 } : undefined}
      onLayout={e => {
        const height = e.nativeEvent.layout.height
        setMeasured(height)
        contentHeight.current = height
        notifyWhenVisible()
      }}>{children}</View>
  </Animated.View>
}
