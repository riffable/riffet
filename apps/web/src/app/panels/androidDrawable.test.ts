import { describe, expect, it } from 'vitest';
import {
  extractAndroidColorRefs,
  isAndroidDrawableXml,
  isNinePatchImage,
  parseAndroidColor,
  renderAndroidDrawableSvg,
} from './androidDrawable';

describe('isAndroidDrawableXml & isNinePatchImage', () => {
  it('recognizes Android res drawable/mipmap XML paths and drawable root elements', () => {
    expect(isAndroidDrawableXml('app/src/main/res/drawable/ic_home.xml', '')).toBe(true);
    expect(isAndroidDrawableXml('res/drawable-night-v24/bg_card.xml', '')).toBe(true);
    expect(isAndroidDrawableXml('res/mipmap-anydpi-v26/ic_launcher.xml', '')).toBe(true);
    expect(isAndroidDrawableXml('icons/custom.xml', '<?xml version="1.0"?><vector />')).toBe(true);
    expect(isAndroidDrawableXml('styles/btn.xml', '<!-- comment --><selector></selector>')).toBe(true);
    expect(isAndroidDrawableXml('styles/pill.xml', '<shape android:shape="rectangle"/>')).toBe(true);
    expect(isAndroidDrawableXml('styles/layers.xml', '<layer-list></layer-list>')).toBe(true);
    expect(isAndroidDrawableXml('styles/ripple.xml', '<ripple android:color="#22000000"/>')).toBe(true);

    expect(isAndroidDrawableXml('app/src/main/AndroidManifest.xml', '<manifest package="com.demo"/>')).toBe(false);
    expect(isAndroidDrawableXml('app/src/main/res/values/strings.xml', '<resources><string name="a">hi</string></resources>')).toBe(false);
    expect(isAndroidDrawableXml('src/Demo.kt', '// <vector android:width="24dp"/>')).toBe(false);
  });

  it('recognizes .9.png nine-patch image paths', () => {
    expect(isNinePatchImage('res/drawable-xhdpi/btn_primary.9.png')).toBe(true);
    expect(isNinePatchImage('RES/BUBBLE.9.PNG')).toBe(true);
    expect(isNinePatchImage('res/drawable-xhdpi/btn_primary.png')).toBe(false);
    expect(isNinePatchImage('res/drawable/btn_9.png')).toBe(false);
  });
});

describe('parseAndroidColor', () => {
  it('parses #RGB, #ARGB, #RRGGBB, #AARRGGBB and @android:color literals', () => {
    expect(parseAndroidColor('#f0a')).toBe('#ff00aa');
    expect(parseAndroidColor('#8f00')).toBe('rgba(255, 0, 0, 0.533)');
    expect(parseAndroidColor('#ff00')).toBe('rgba(255, 0, 0, 1)');
    expect(parseAndroidColor('#1A2b3C')).toBe('#1a2b3c');
    expect(parseAndroidColor('#80FF0000')).toBe('rgba(255, 0, 0, 0.502)');
    expect(parseAndroidColor('#00112233')).toBe('rgba(17, 34, 51, 0)');
    expect(parseAndroidColor('@android:color/transparent')).toBe('transparent');
    expect(parseAndroidColor('@android:color/white')).toBe('#ffffff');
    expect(parseAndroidColor('@android:color/black')).toBe('#000000');
  });

  it('resolves @color refs via palette and rejects unresolved or invalid values', () => {
    expect(parseAndroidColor('@color/brand', { brand: '#FF336699' })).toBe('rgba(51, 102, 153, 1)');
    expect(parseAndroidColor('@color/accent', { '@color/accent': '#09f' })).toBe('#0099ff');
    expect(parseAndroidColor('@color/missing')).toBeUndefined();
    expect(parseAndroidColor('javascript:alert(1)')).toBeUndefined();
    expect(parseAndroidColor('#fff" onclick="alert(1)')).toBeUndefined();
  });

  it('ignores prototype property names like @android:color/toString and @color/constructor without crashing', () => {
    expect(parseAndroidColor('@android:color/toString')).toBeUndefined();
    expect(parseAndroidColor('@android:color/constructor')).toBeUndefined();
    expect(parseAndroidColor('@android:color/__proto__')).toBeUndefined();
    expect(parseAndroidColor('@color/constructor', {})).toBeUndefined();
    expect(parseAndroidColor('@color/toString', { brand: '#ff0000' })).toBeUndefined();

    const xml = `<vector xmlns:android="http://schemas.android.com/apk/res/android"
      android:width="24dp" android:height="24dp" android:viewportWidth="24" android:viewportHeight="24">
      <path android:pathData="M0,0 L24,24" android:fillColor="@android:color/toString" android:strokeColor="@color/constructor" android:strokeWidth="2" />
    </vector>`;
    const rendered = renderAndroidDrawableSvg(xml, { colorMap: {} });
    expect(rendered.kind).toBe('vector');
    expect(rendered.svg).toBeDefined();
    expect(rendered.unresolvedRefs).toEqual(['@color/constructor']);

    const selectorXml = `<selector xmlns:android="http://schemas.android.com/apk/res/android">
      <item android:state_toString="true"><shape><solid android:color="#ff0000" /></shape></item>
      <item><shape><solid android:color="#00ff00" /></shape></item>
    </selector>`;
    const selectorRes = renderAndroidDrawableSvg(selectorXml, { states: {} });
    expect(selectorRes.svg).toContain('fill="#00ff00"');
  });
});

describe('renderAndroidDrawableSvg', () => {
  it('renders <vector> with <group> transforms, fillType evenOdd, clip-path, and <aapt:attr> gradient', () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
      <vector xmlns:android="http://schemas.android.com/apk/res/android"
        xmlns:aapt="http://schemas.android.com/aapt"
        android:width="24dp"
        android:height="24dp"
        android:viewportWidth="24"
        android:viewportHeight="24"
        android:alpha="0.9">
        <group
          android:name="rotGroup"
          android:rotation="45"
          android:pivotX="12"
          android:pivotY="12"
          android:scaleX="0.8"
          android:scaleY="0.8"
          android:translateX="1"
          android:translateY="2">
          <clip-path android:pathData="M0,0 L24,0 L24,24 L0,24 Z" />
          <path
            android:pathData="M4,4 L20,4 L20,20 L4,20 Z M8,8 L16,8 L16,16 L8,16 Z"
            android:fillType="evenOdd"
            android:strokeColor="#80000000"
            android:strokeWidth="1.5"
            android:strokeLineCap="round"
            android:strokeLineJoin="bevel">
            <aapt:attr name="android:fillColor">
              <gradient
                android:type="linear"
                android:startX="4"
                android:startY="4"
                android:endX="20"
                android:endY="20">
                <item android:offset="0" android:color="#FF00AAFF" />
                <item android:offset="1" android:color="#80FF00AA" />
              </gradient>
            </aapt:attr>
          </path>
        </group>
      </vector>`;

    const result = renderAndroidDrawableSvg(xml);
    expect(result.kind).toBe('vector');
    expect(result.widthLabel).toBe('24dp');
    expect(result.heightLabel).toBe('24dp');
    expect(result.viewport).toEqual({ width: 24, height: 24 });
    expect(result.svg).toBeDefined();
    expect(result.svg).toContain('viewBox="0 0 24 24"');
    expect(result.svg).toContain('opacity="0.9"');
    expect(result.svg).toContain('translate(1, 2) translate(12, 12) rotate(45) scale(0.8, 0.8) translate(-12, -12)');
    expect(result.svg).toContain('<clipPath id="clip-');
    expect(result.svg).toContain('fill-rule="evenodd"');
    expect(result.svg).toContain('stroke="rgba(0, 0, 0, 0.502)"');
    expect(result.svg).toContain('stroke-linecap="round"');
    expect(result.svg).toContain('stroke-linejoin="bevel"');
    expect(result.svg).toContain('<linearGradient id="grad-');
    expect(result.svg).toContain('stop-color="#00aaff"');
    expect(result.svg).toContain('stop-color="#ff00aa"');
    expect(result.svg).toContain('stop-opacity="0.502"');
  });

  it('renders <shape> rounded rectangle with gradient and dashed stroke, plus oval', () => {
    const rectXml = `
      <shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="rectangle">
        <size android:width="160dp" android:height="48dp" />
        <corners android:radius="12dp" />
        <gradient
          android:angle="90"
          android:startColor="#FF112233"
          android:centerColor="#FF445566"
          android:endColor="#FF778899" />
        <stroke android:width="2dp" android:color="#FFFFFF" android:dashWidth="4dp" android:dashGap="2dp" />
      </shape>`;

    const rectResult = renderAndroidDrawableSvg(rectXml);
    expect(rectResult.kind).toBe('shape');
    expect(rectResult.widthLabel).toBe('160dp');
    expect(rectResult.heightLabel).toBe('48dp');
    expect(rectResult.svg).toContain('<linearGradient id="sgrad-');
    expect(rectResult.svg).toContain('x1="50%" y1="100%" x2="50%" y2="0%"');
    expect(rectResult.svg).toContain('<rect x="1" y="1" width="158" height="46" rx="12" ry="12"');
    expect(rectResult.svg).toContain('stroke="#ffffff" stroke-width="2" stroke-dasharray="4 2"');

    const ovalXml = `
      <shape xmlns:android="http://schemas.android.com/apk/res/android" android:shape="oval">
        <size android:width="40dp" android:height="40dp" />
        <solid android:color="#3366ff" />
      </shape>`;
    const ovalResult = renderAndroidDrawableSvg(ovalXml);
    expect(ovalResult.kind).toBe('shape');
    expect(ovalResult.svg).toContain('<ellipse cx="20" cy="20" rx="20" ry="20" fill="#3366ff"/>');
  });

  it('matches <selector> states accurately between default, pressed, and disabled states', () => {
    const selectorXml = `
      <selector xmlns:android="http://schemas.android.com/apk/res/android">
        <item android:state_pressed="true">
          <shape android:shape="rectangle"><solid android:color="#ff0000" /></shape>
        </item>
        <item android:state_enabled="false">
          <shape android:shape="rectangle"><solid android:color="#999999" /></shape>
        </item>
        <item>
          <shape android:shape="rectangle"><solid android:color="#00aa00" /></shape>
        </item>
      </selector>`;

    const defaultRes = renderAndroidDrawableSvg(selectorXml);
    expect(defaultRes.kind).toBe('selector');
    expect(defaultRes.availableStates).toEqual(['state_pressed', 'state_enabled']);
    expect(defaultRes.svg).toContain('fill="#00aa00"');

    const pressedRes = renderAndroidDrawableSvg(selectorXml, { states: { state_pressed: true } });
    expect(pressedRes.svg).toContain('fill="#ff0000"');

    const disabledRes = renderAndroidDrawableSvg(selectorXml, { states: { state_enabled: false } });
    expect(disabledRes.svg).toContain('fill="#999999"');
  });

  it('renders <layer-list> and gracefully reports unresolved @drawable/ references', () => {
    const layerXml = `
      <layer-list xmlns:android="http://schemas.android.com/apk/res/android">
        <item>
          <shape android:shape="rectangle">
            <size android:width="64dp" android:height="64dp" />
            <solid android:color="#223344" />
            <corners android:radius="8dp" />
          </shape>
        </item>
        <item android:left="8dp" android:top="8dp" android:right="8dp" android:bottom="8dp"
          android:drawable="@drawable/ic_overlay_missing" />
      </layer-list>`;

    const result = renderAndroidDrawableSvg(layerXml);
    expect(result.kind).toBe('layer-list');
    expect(result.svg).toContain('fill="#223344"');
    expect(result.unresolvedRefs).toEqual(['@drawable/ic_overlay_missing']);
  });

  it('blocks malicious script tags, event handlers, and javascript: URIs', () => {
    const maliciousXml = `
      <vector xmlns:android="http://schemas.android.com/apk/res/android"
        android:width="24dp"
        android:height="24dp"
        android:viewportWidth="24"
        android:viewportHeight="24"
        onload="alert(1)">
        <script>alert('xss')</script>
        <group android:name="&quot; onmouseover=&quot;alert(1)">
          <path
            android:pathData="M0,0 L10,10&quot; onclick=&quot;alert(1)"
            android:fillColor="javascript:alert(1)"
            android:strokeColor="#ff0000&quot; onload=&quot;alert(2)" />
        </group>
      </vector>`;

    const result = renderAndroidDrawableSvg(maliciousXml);
    expect(result.kind).toBe('vector');
    expect(result.svg).toBeDefined();
    const svg = result.svg!;
    expect(svg.toLowerCase()).not.toContain('<script');
    expect(svg.toLowerCase()).not.toContain('onload');
    expect(svg.toLowerCase()).not.toContain('onclick');
    expect(svg.toLowerCase()).not.toContain('onmouseover');
    expect(svg.toLowerCase()).not.toContain('javascript:');
    expect(svg).toContain('fill="none"');
  });

  it('renders unresolved @color/* refs with a visible fallback tint and resolves them when colorMap is supplied', () => {
    const vectorXml = `<vector xmlns:android="http://schemas.android.com/apk/res/android"
      android:width="13dp"
      android:height="47dp"
      android:viewportWidth="13"
      android:viewportHeight="47">
      <path
        android:pathData="M0,47 L13,23.5 L0,0 Z"
        android:fillColor="@color/ConstBGPanelReverse"
        android:fillType="evenOdd"/>
    </vector>`;

    const refs = extractAndroidColorRefs(vectorXml);
    expect(refs).toEqual([{ ref: '@color/ConstBGPanelReverse', name: 'ConstBGPanelReverse', line: 8, column: 35 }]);

    const unresolved = renderAndroidDrawableSvg(vectorXml, { unresolvedColor: '#3f3f46' });
    expect(unresolved.svg).toContain('fill="#3f3f46"');
    expect(unresolved.svg).not.toContain('fill="none"');
    expect(unresolved.unresolvedRefs).toEqual(['@color/ConstBGPanelReverse']);

    const resolved = renderAndroidDrawableSvg(vectorXml, { colorMap: { '@color/ConstBGPanelReverse': '#FF161823' } });
    expect(resolved.svg).toContain('fill="rgba(22, 24, 35, 1)"');
    expect(resolved.unresolvedRefs).toBeUndefined();
  });
});
