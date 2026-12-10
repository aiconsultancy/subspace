import Foundation

extension IrcIssuedLogin: CustomStringConvertible,
    CustomDebugStringConvertible,
    CustomReflectable
{
    public var description: String {
        "IrcIssuedLogin(nickname: \(String(reflecting: nickname)), username: \(String(reflecting: username)), password: \"***\")"
    }

    public var debugDescription: String {
        description
    }

    public var customMirror: Mirror {
        Mirror(
            self,
            children: [
                ("nickname", nickname),
                ("username", username),
                ("password", "***"),
            ],
            displayStyle: .struct
        )
    }
}
