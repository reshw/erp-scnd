import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 영수증 판독 라우트가 런타임에 전표 관행 문서를 읽어 프롬프트에 넣는다.
  outputFileTracingIncludes: {
    '/api/receipts/*/extract': ['./docs/manual-posting-conventions.md'],
  },
};

export default nextConfig;
