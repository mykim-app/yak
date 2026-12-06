// 우리집 약장 설정
// 가족과 함께 쓰기(여러 기기에서 같은 약장 보기)에 쓰는 Supabase 연결 정보입니다.
// supabaseKey를 비워 두면 '이 기기에만 저장' 방식으로만 동작합니다.
//
// supabaseKey 넣는 곳: Supabase 대시보드 → Project Settings → API Keys →
//   'Publishable key'(sb_publishable_로 시작) 또는 Legacy 탭의 'anon public' 키
// 이 키는 화면(브라우저)에서 쓰도록 만든 공개용 키입니다. 비밀 키(service_role, sb_secret_)는 절대 넣지 마세요.
// 다른 사람의 약장은 데이터베이스 규칙(supabase/cabinet.sql)으로 막혀 있어 이 키만으로는 볼 수 없습니다.
window.YAK_CONFIG = {
  supabaseUrl: 'https://vewmmndhipvazzmttzzr.supabase.co',
  supabaseKey: '',
};
