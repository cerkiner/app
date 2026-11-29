import { gh, integer, pages, repository, TASK_WORKFLOW } from './lib.mjs';

const repo = repository(process.env.GH_REPO || 'cerkiner/app');
const number = integer(process.argv[2]);
const pr = gh('repos/' + repo + '/pulls/' + number);
const endpoint = 'repos/' + repo + '/actions/workflows/' + TASK_WORKFLOW + '/runs?per_page=100&created=' +
  encodeURIComponent('>=' + pr.created_at);
const runs = pages(endpoint).flatMap(page => page.workflow_runs || [])
  .filter(run => run.display_title.startsWith('PR follow-up · #' + number + ' · '));
let jobs = 0;
let pending = 0;
let seconds = 0;
for (const run of runs) {
  for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
    const result = pages('repos/' + repo + '/actions/runs/' + run.id + '/attempts/' +
      attempt + '/jobs?per_page=100').flatMap(page => page.jobs || []);
    for (const job of result) {
      if (job.conclusion === 'skipped') continue;
      if (!job.started_at || !job.completed_at) {
        pending++;
        continue;
      }
      jobs++;
      seconds += (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
    }
  }
}
console.log(JSON.stringify({ repository: repo, pull_request: number, follow_up_runs: runs.length,
  completed_jobs: jobs, pending_jobs: pending, runner_minutes: Math.round(seconds / 6) / 10 }, null, 2));
