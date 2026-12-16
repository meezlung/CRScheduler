// Exports scraped course/section data (the CRScraper `data` array) as a CSV
// file and triggers a browser download.
export function exportScrapedDataToCSV(crscraperData, filename = 'scraped_schedule.csv') {
  const headers = [
    'Course', 'Section', 'Class Code', 'Day', 'Time', 'Room',
    'Instructors', 'Available Slots', 'Total Slots', 'Demand', 'Credits', 'Probability'
  ];
  const rows = [headers];

  crscraperData.forEach(courseObj => {
    const courseName = Object.keys(courseObj)[0];
    courseObj[courseName].forEach(sectionObj => {
      const sectionName = Object.keys(sectionObj)[0];
      sectionObj[sectionName].forEach(meet => {
        rows.push([
          courseName,
          sectionName,
          meet['Class Code'] ?? '',
          meet.Day ?? '',
          meet.Time ?? '',
          meet.Room ?? '',
          meet.Instructors ?? '',
          meet['Available Slots'] ?? '',
          meet['Total Slots'] ?? '',
          meet.Demand ?? '',
          meet.Credits ?? '',
          meet.Probability ?? ''
        ]);
      });
    });
  });

  const csvContent = rows.map(row => row.map(csvEscape).join(',')).join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);

  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}
