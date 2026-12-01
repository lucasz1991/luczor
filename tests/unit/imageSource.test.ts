import { describe, expect, it } from 'vitest'
import { imageSourceAllowsTool, requestedImageSource } from '@/services/imageSource'

describe('image source attribution', () => {
  it.each([
    ['kamera öffnen und berichten was zu sehen ist', 'camera'],
    ['Bitte die Webcam starten', 'camera'],
    ['Open the camera and describe the image', 'camera'],
    ['Was siehst du gerade in meiner Webcam?', 'camera'],
    ['Kannst du das Kamerabild im Medien-Tab analysieren?', 'camera'],
    ['Read the text in the Andock camera.', 'camera'],
    ['Ist die Kamera verfügbar?', 'camera'],
    ['Kannst du die Andock Kamera jetzt nutzen?', 'camera'],
    ['Öffne die Kamera, keine Bildschirmaufnahme.', 'camera'],
    ['Die Kamera bitte nicht öffnen.', undefined],
    ['Bildschirmfoto vom gewählten Monitor aufnehmen', 'desktop'],
    ['Bitte einen Screenshot im internen Browser erfassen', 'browser'],
    ['Wie öffne ich meine Webcam?', undefined],
    ['Dokumentiere, wie man die Kamera öffnet.', undefined],
    ['Lies den Text auf dem bereitgestellten Kamerabild.', undefined],
  ])('classifies %s', (text, expected) => {
    expect(requestedImageSource(text)).toBe(expected)
  })

  it('admits only the requested capture source and permits reading existing artifacts', () => {
    expect(imageSourceAllowsTool('camera', 'os_screen_capture')).toBe(false)
    expect(imageSourceAllowsTool('camera', 'browser_screenshot')).toBe(false)
    expect(imageSourceAllowsTool('camera', 'camera_status')).toBe(true)
    expect(imageSourceAllowsTool('camera', 'camera_capture')).toBe(true)
    expect(imageSourceAllowsTool('desktop', 'camera_capture')).toBe(false)
    expect(imageSourceAllowsTool(undefined, 'camera_capture')).toBe(false)
    expect(imageSourceAllowsTool('browser', 'image_analyze', { action: 'capture' })).toBe(false)
    expect(imageSourceAllowsTool('browser', 'image_analyze', { action: 'ocr' })).toBe(true)
    expect(imageSourceAllowsTool('browser', 'browser_screenshot')).toBe(true)
    expect(imageSourceAllowsTool('desktop', 'os_screen_capture')).toBe(true)
  })
})
