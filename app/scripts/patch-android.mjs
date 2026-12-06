// cap add android 로 만든 안드로이드 프로젝트에 우리 앱 설정을 덧입힌다(GitHub Actions에서 실행).
// - 알림 아이콘 복사
// - 앱 버전 번호를 빌드 번호로 (업데이트 설치가 되도록 매번 커짐)
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
cpSync('android-extra/res', 'android/app/src/main/res', { recursive: true });
const run = Number(process.env.BUILD_NUMBER || 1);
const gradle = 'android/app/build.gradle';
let g = readFileSync(gradle, 'utf8');
g = g.replace(/versionCode \d+/, `versionCode ${run}`).replace(/versionName "[^"]*"/, `versionName "1.0.${run}"`);
writeFileSync(gradle, g);
console.log(`버전 1.0.${run} (코드 ${run})`);
