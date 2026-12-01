import { redirect } from 'next/navigation';
// Render the settings page.
export default function Page() {
  redirect('/admin/settings');
}
