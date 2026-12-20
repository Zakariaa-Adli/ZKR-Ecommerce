import { notFound } from 'next/navigation';

/**
 * Unknown or retired admin sections return a regular 404 instead of a
 * placeholder page. The sidebar only links to sections that are implemented.
 */
export default function AdminUnknownSection() {
  notFound();
}
