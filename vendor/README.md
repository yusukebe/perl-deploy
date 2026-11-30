# Vendored Perl modules

The server gives these to CGI apps, so that `use CGI;` and `use CGI::Carp;` work. CGI.pm left the Perl core in 5.22, and old CGI scripts expect it to be there.

## perl5/CGI.pm and perl5/CGI/ (CGI.pm 3.65)

- Source: https://cpan.metacpan.org/authors/id/M/MA/MARKSTOS/CGI.pm-3.65.tar.gz
- Authors: Lincoln D. Stein and others
- License: CGI.pm itself may be used and modified freely, provided that the copyright notice stays in the file and that modified versions say what was changed (see the top of the file). The modules under `CGI/` are under the same terms as Perl itself.
- Why 3.65: it is the line that shipped with Perl 5.20 and needs nothing but itself. Later versions need HTML::Entities (4.14 and up), which is a C extension, and URI (5.x). Neither runs on Perl compiled to Wasm.
- The files are the `lib/` of the distribution, without the parts for Apache and FastCGI. Nothing is modified.
