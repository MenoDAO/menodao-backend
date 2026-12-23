import { noticeImage } from './notice-media';
const record = { id: 12345, opportunityTitle: 'Kenya dental outreach' };
test('selects publisher thumbnails and images in the actual notice', () => {
  const url = 'https://nih.gov/images/outreach.jpg';
  expect(noticeImage({ ...record, thumbnailUrl: url }, '12345')).toBe(url);
  expect(
    noticeImage(
      { ...record, synopsis: { synopsisDesc: '<img src="' + url + '">' } },
      '12345',
    ),
  ).toBe(url);
  expect(
    noticeImage(
      record,
      '12345',
      '<meta property="og:title" content="Kenya dental outreach"><meta content="' +
        url +
        '" property="og:image">',
    ),
  ).toBe(url);
  expect(
    noticeImage(
      record,
      '12345',
      '<meta property="og:image" content="' + url + '">',
    ),
  ).toBeUndefined();
  expect(
    noticeImage(
      record,
      '12345',
      '<meta name="twitter:image" content="/photos/12345.jpg">',
    ),
  ).toContain('12345.jpg');
});
test.each([
  'https://menodao.org/gallery/image-1.jpg',
  'https://nih.gov.example.org/x.jpg',
  'https://www.grants.gov/logo.png',
  'http://nih.gov/x.jpg',
  'data:text/html,x',
  'https://nih.gov/a.svg',
])('rejects unrelated or unsafe media %s', (image) =>
  expect(noticeImage({ ...record, image }, '12345')).toBeUndefined(),
);
