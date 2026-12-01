import { redirect } from 'next/navigation';
// Render the agents page.
export default function Page() {
  redirect('/admin/agents');
}
