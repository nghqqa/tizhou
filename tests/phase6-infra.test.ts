import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeWebSourceHash } from '../vite.pwa'
import { computeVersionCode } from '../scripts/bump-version.mjs'

const ROOT = resolve(import.meta.dirname, '..')

describe('Phase 6 工程基建与原生配置护栏', () => {
  it('computeWebSourceHash 将 VITE_API_BASE_URL 与 VITE_PRIVACY_POLICY_URL 纳入哈希', () => {
    const base = computeWebSourceHash({ apiBaseUrl: '', privacyPolicyUrl: '' })
    const withApi = computeWebSourceHash({
      apiBaseUrl: 'https://api.example.com',
      privacyPolicyUrl: ''
    })
    const withPrivacy = computeWebSourceHash({
      apiBaseUrl: 'https://api.example.com',
      privacyPolicyUrl: 'https://example.com/privacy'
    })
    expect(withApi).not.toBe(base)
    expect(withPrivacy).not.toBe(withApi)
    expect(
      computeWebSourceHash({
        apiBaseUrl: ' https://api.example.com ',
        privacyPolicyUrl: ' https://example.com/privacy '
      })
    ).toBe(withPrivacy)
  })

  it('check-app-env.mjs 在缺失或非法 VITE_API_BASE_URL 时阻断构建', () => {
    const script = resolve(ROOT, 'scripts', 'check-app-env.mjs')
    expect(() =>
      execFileSync(process.execPath, [script], {
        env: { ...process.env, VITE_API_BASE_URL: '', ALLOW_EMPTY_API_BASE_URL: '' },
        stdio: 'pipe'
      })
    ).toThrow()
    expect(() =>
      execFileSync(process.execPath, [script], {
        env: { ...process.env, VITE_API_BASE_URL: 'ftp://invalid.local' },
        stdio: 'pipe'
      })
    ).toThrow()
    expect(() =>
      execFileSync(process.execPath, [script], {
        env: { ...process.env, VITE_API_BASE_URL: 'https://api.example.com' },
        stdio: 'pipe'
      })
    ).not.toThrow()
    expect(() =>
      execFileSync(process.execPath, [script], {
        env: { ...process.env, VITE_API_BASE_URL: '', ALLOW_EMPTY_API_BASE_URL: '1' },
        stdio: 'pipe'
      })
    ).not.toThrow()
  })

  it('bump-version.mjs computeVersionCode 计算正确并拦截越界版本段', () => {
    expect(computeVersionCode('1.0.63')).toBe(10063)
    expect(computeVersionCode('2.15.4')).toBe(21504)
    expect(() => computeVersionCode('1.100.0')).toThrow()
    expect(() => computeVersionCode('1.0.100')).toThrow()
  })

  it('Android 与 iOS 原生配置关键安全与版本项一致', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      version: string
    }
    const code = computeVersionCode(pkg.version)

    const gradle = readFileSync(resolve(ROOT, 'android/app/build.gradle'), 'utf8')
    expect(gradle).toContain('targetSdk = rootProject.ext.targetSdkVersion')
    expect(gradle).toContain('allowUnsignedRelease')
    expect(gradle).toContain(`versionCode ${code}`)

    const manifest = readFileSync(resolve(ROOT, 'android/app/src/main/AndroidManifest.xml'), 'utf8')
    expect(manifest).toContain('android:allowBackup="false"')
    expect(
      existsSync(resolve(ROOT, 'android/app/src/debug/res/xml/network_security_config.xml'))
    ).toBe(true)

    const instrTest = readFileSync(
      resolve(ROOT, 'android/app/src/androidTest/java/com/tizhou/app/ExampleInstrumentedTest.java'),
      'utf8'
    )
    expect(instrTest).toContain('package com.tizhou.app;')
    expect(instrTest).toContain('assertEquals("com.tizhou.app", appContext.getPackageName());')

    const unitTest = readFileSync(
      resolve(ROOT, 'android/app/src/test/java/com/tizhou/app/ExampleUnitTest.java'),
      'utf8'
    )
    expect(unitTest).toContain('package com.tizhou.app;')

    const pbxproj = readFileSync(resolve(ROOT, 'ios/App/App.xcodeproj/project.pbxproj'), 'utf8')
    expect(pbxproj).toContain(`MARKETING_VERSION = ${pkg.version};`)
    expect(pbxproj).toContain(`CURRENT_PROJECT_VERSION = ${code};`)

    const plist = readFileSync(resolve(ROOT, 'ios/App/App/Info.plist'), 'utf8')
    expect(plist).toContain('<string>zh_CN</string>')
    expect(plist).toContain('<string>arm64</string>')
    expect(plist).toContain('<key>ITSAppUsesNonExemptEncryption</key>')
  })
})
