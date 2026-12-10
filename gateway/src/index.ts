import './env';
import { createApp } from './app';
import { dataServiceUrl, getGrpcClient } from './grpc/client';

// Fail fast on missing mTLS material instead of on the first request.
getGrpcClient();

const app = createApp();
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';

app.listen(Number(PORT), HOST, () => {
  console.log(`=======================================================`);
  console.log(`Node.js API Gateway running at http://${HOST}:${PORT}`);
  console.log(`Forwarding gRPC requests to: ${dataServiceUrl}`);
  console.log(`Dashboard UI: http://localhost:${PORT}`);
  console.log(`=======================================================`);
});
