import { redirect } from 'next/navigation';
// Render the users page.
export default function Page() {
  redirect('/admin/users');
}
