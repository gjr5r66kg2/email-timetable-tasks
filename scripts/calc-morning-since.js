// Calculate minutes since last working day's 17:00 (for morning email check)
const now = new Date();
const day = now.getDay(); // 0=Sun, 1=Mon, 2=Tue, ..., 6=Sat

// Days to go back to reach the last working day
let daysBack;
if (day === 1) daysBack = 3;      // Monday → go back to Friday
else if (day === 0) daysBack = 2; // Sunday → go back to Friday
else daysBack = 1;                // Tue-Sat → yesterday

const lastWD = new Date(now);
lastWD.setDate(lastWD.getDate() - daysBack);
lastWD.setHours(17, 0, 0, 0);

const sinceMinutes = Math.round((now - lastWD) / 60000);
console.log(sinceMinutes);
