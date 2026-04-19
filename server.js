import express from 'express';

const app = express();
const port = 3131;

app.get('/', (req, res) => {
  res.send('Hello world!');
});

app.listen(port, () => {
  console.log(`Server is running at http://localhost:${port}`);
});

