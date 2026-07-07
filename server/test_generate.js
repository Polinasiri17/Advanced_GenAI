const http = require('http');
const jwt = require('jsonwebtoken');

const token = jwt.sign({ id: '6a3242bc9c5be834678a987d', email: 'prasaad@gmail.com', role: 'admin' }, process.env.ACCESS_TOKEN_SECRET || 'access_secret_key', { expiresIn: '1h' });

function post(path, data) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'localhost',
      port: 3001,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
      }
    };
    const req = http.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(body || '{}');
          resolve({ status: res.statusCode, body: json });
        } catch (e) {
          resolve({ status: res.statusCode, body: body });
        }
      });
    });
    req.on('error', reject);
    req.write(JSON.stringify(data));
    req.end();
  });
}

function del(path) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'localhost',
      port: 3001,
      path,
      method: 'DELETE',
      headers: {
        'Authorization': 'Bearer ' + token,
      }
    };
    const req = http.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  try {
    console.log('Token created');
    const gen = await post('/api/blogs/generate', { topic: 'Test generated blog from script' });
    console.log('Generate status', gen.status);
    console.log('Generate body', gen.body);
    const id = gen.body._id || gen.body.blogId;
    if (!id) {
      console.error('No id in response');
      process.exit(1);
    }
    const delRes = await del('/api/blogs/' + id);
    console.log('Delete status', delRes.status);
    console.log('Delete body', delRes.body);
  } catch (e) {
    console.error('Error', e.message);
    process.exit(1);
  }
})();
